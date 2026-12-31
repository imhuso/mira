import {
  ArrowLeft,
  BarChart3,
  Bell,
  Blocks,
  BookOpen,
  Bot,
  Brain,
  CalendarClock,
  Check,
  ChevronDown,
  ChevronRight,
  Cpu,
  FileText,
  Globe,
  Info,
  HardDrive,
  Keyboard,
  Layers,
  Lock,
  Monitor,
  Moon,
  Puzzle,
  Search,
  ShieldCheck,
  Sliders,
  Smartphone,
  Sparkles,
  Sun,
  UserCog,
  Users,
  Wrench,
  X,
} from "lucide-react";
import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import type { LanguagePref } from "../i18n/index.ts";
import { cn } from "../lib/cn.ts";
import { formatUserError } from "../lib/humanize-error.ts";
import { useConfigKeyWritable } from "../lib/use-config-key-writable.ts";
import { toast } from "../store/toast-store.ts";
import { useIsCoarsePointer, useLayoutMode } from "../lib/layout-mode.ts";
import {
  matchSettingsItemsByTab,
  settingsMatchById,
  tokenizeSearchQuery,
  type SettingsSearchMatch,
  type SettingsTabMeta,
  type TeamSubTabId,
} from "../lib/settings-search.ts";
import { usePresence } from "../lib/use-ui-motion.ts";
import {
  FALLBACK_DEFAULT_WORKTREE_DIR,
  fetchGlobalDefaultUseWorktree,
  fetchGlobalWorktreeDir,
  fetchWorktreeCleanupConfig,
  pruneWorktrees,
  updateGlobalDefaultUseWorktree,
  updateGlobalWorktreeDir,
  updateWorktreeCleanupSetting,
  type WorktreeCleanupConfigView,
} from "../lib/worktree-client.ts";
import {
  getCoreClient,
  isVisibleThreadSession,
  useSessionStore,
} from "../store/session-store.ts";
import {
  useSettingsStore,
  type FontSizeScale,
  type SettingsTab,
  type ThemeMode,
} from "../store/settings-store.ts";
import { useOpenInStore } from "../store/open-in-store.ts";
import {
  getOpenInCategoryLabel,
  getOpenInTargetLabel,
  groupOpenInTargets,
  OpenInAppIcon,
} from "./open-in/OpenInAppIcon.tsx";
import { GlobalInstructionsSettingsTab } from "./capabilities/GlobalInstructionsSettingsTab.tsx";
import { GlobalMcpSettingsTab } from "./capabilities/GlobalMcpSettingsTab.tsx";
import { GlobalSkillsSettingsTab } from "./capabilities/GlobalSkillsSettingsTab.tsx";
import { DefaultModelsSettingsTab } from "./DefaultModelsSettingsTab.tsx";
import { MemorySettingsTab } from "./MemorySettingsTab.tsx";
import { ModelsSettingsTab } from "./ModelsSettingsTab.tsx";
import {
  PERMISSION_MODE_CHANGED_EVENT,
  PermissionPicker,
  type PermissionMode,
} from "./PermissionPicker.tsx";
import { PluginsSettingsTab } from "./PluginsSettingsTab.tsx";
import {
  SIDEBAR_DEFAULT,
  SIDEBAR_DEFAULT_RATIO,
  SidebarResizer,
  getEffectiveSidebarMax,
  resolveProportionalSidebarWidth,
  resolveSidebarRatio,
  type SidebarDragPreview,
} from "./SidebarResizer.tsx";
import { UpdateIndicator } from "./sidebar/UpdateIndicator.tsx";
import { AboutSettingsTab } from "./settings/AboutSettingsTab.tsx";
import { AutomationSettingsTab } from "./settings/AutomationSettingsTab.tsx";
import { BrowserSettingsTab } from "./settings/BrowserSettingsTab.tsx";
import { ChangeGateSettingsSection } from "./settings/ChangeGateSettingsSection.tsx";
import { CompactionSettingsSection } from "./settings/CompactionSettingsSection.tsx";
import { PromptCacheSettingsSection } from "./settings/PromptCacheSettingsSection.tsx";
import { FontSettings } from "./settings/FontSettings.tsx";
import { LayeredConfigTab } from "./settings/LayeredConfigTab.tsx";
import { NotificationChannelsSection } from "./settings/NotificationChannelsSection.tsx";
import { CliSettingsSection } from "./settings/CliSettingsSection.tsx";
import { DaemonSettingsSection } from "./settings/DaemonSettingsSection.tsx";
import { PowerSettingsSection } from "./settings/PowerSettingsSection.tsx";
import { UpdateSettingsSection } from "./settings/UpdateSettingsSection.tsx";
import { PrivacySettingsTab } from "./settings/PrivacySettingsTab.tsx";
import { RemoteSettingsTab } from "./settings/RemoteSettingsTab.tsx";
import { RolesSettingsTab } from "./settings/RolesSettingsTab.tsx";
import { RuntimeSettingsTab } from "./settings/RuntimeSettingsTab.tsx";
import { ShortcutsSettingsTab } from "./settings/ShortcutsSettingsTab.tsx";
import { StorageSettingsTab } from "./settings/StorageSettingsTab.tsx";
import { UsageSettingsTab } from "./settings/UsageSettingsTab.tsx";
import { TeamSettingsTab } from "./settings/TeamSettingsTab.tsx";
import { ThemePresetPicker } from "./settings/ThemePresetGrid.tsx";
import { ToolsSettingsTab } from "./settings/ToolsSettingsTab.tsx";
import { useTopbarStore } from "../store/topbar-store.ts";
import { Button } from "./ui/button.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu.tsx";
import { IconButton } from "./ui/icon-button.tsx";
import { NavBar } from "./ui/nav-stack.tsx";
import { PANEL_MOTION_MS } from "./ui/adaptive-panel.tsx";
import { PathPicker } from "./ui/path-picker.tsx";
import { SegmentedControl } from "./ui/segmented-control.tsx";
import { Select } from "./ui/select.tsx";
import { Switch } from "./ui/switch.tsx";

interface NavItem {
  readonly id: SettingsTab;
  readonly labelKey: string;
  readonly icon: typeof Sliders;
}

const NAV_GROUPS: readonly {
  readonly groupKey: string;
  readonly items: readonly NavItem[];
}[] = [
  {
    groupKey: "settings.navGroups.general",
    items: [
      { id: "general", labelKey: "settings.tabs.general", icon: Sliders },
      { id: "shortcuts", labelKey: "settings.tabs.shortcuts", icon: Keyboard },
    ],
  },
  {
    groupKey: "settings.navGroups.agent",
    items: [
      { id: "models", labelKey: "settings.tabs.models", icon: Layers },
      {
        id: "defaultModels",
        labelKey: "settings.tabs.defaultModels",
        icon: Sparkles,
      },
      {
        id: "roles",
        labelKey: "settings.tabs.roles",
        icon: UserCog,
      },
      {
        id: "team",
        labelKey: "settings.tabs.team",
        icon: Users,
      },
      {
        id: "instructions",
        labelKey: "settings.tabs.instructions",
        icon: FileText,
      },
      {
        id: "memory",
        labelKey: "settings.tabs.memory",
        icon: Brain,
      },
    ],
  },
  {
    groupKey: "settings.navGroups.extensions",
    items: [
      {
        id: "tools",
        labelKey: "settings.tabs.tools",
        icon: Wrench,
      },
      {
        id: "browser",
        labelKey: "settings.tabs.browser",
        icon: Globe,
      },
      {
        id: "skills",
        labelKey: "settings.tabs.skills",
        icon: BookOpen,
      },
      {
        id: "mcp",
        labelKey: "settings.tabs.mcp",
        icon: Blocks,
      },
      { id: "plugins", labelKey: "settings.tabs.plugins", icon: Puzzle },
    ],
  },
  {
    groupKey: "settings.navGroups.automationSafety",
    items: [
      {
        id: "notifications",
        labelKey: "settings.tabs.notifications",
        icon: Bell,
      },
      {
        id: "unattended",
        labelKey: "settings.tabs.unattended",
        icon: Bot,
      },
      {
        id: "automation",
        labelKey: "settings.tabs.automation",
        icon: CalendarClock,
      },
      {
        id: "changeGate",
        labelKey: "settings.tabs.changeGate",
        icon: ShieldCheck,
      },
      {
        id: "privacy",
        labelKey: "settings.tabs.privacy",
        icon: Lock,
      },
    ],
  },
  {
    groupKey: "settings.navGroups.system",
    items: [
      { id: "runtime", labelKey: "settings.tabs.runtime", icon: Cpu },
      { id: "usage", labelKey: "settings.tabs.usage", icon: BarChart3 },
      { id: "storage", labelKey: "settings.tabs.storage", icon: HardDrive },
      {
        id: "remote",
        labelKey: "settings.tabs.remote",
        icon: Smartphone,
      },
    ],
  },
];

const ABOUT_NAV_ITEM: NavItem = {
  id: "about",
  labelKey: "settings.tabs.about",
  icon: Info,
};

/**
 * Tabs whose whole surface is one command domain: hidden when the connected token denies
 * that command (remote `operate` scope), so the nav never offers a dead page.
 */
const TAB_REQUIRED_COMMAND: Readonly<Partial<Record<SettingsTab, string>>> = {
  automation: "automation.list",
  remote: "remoteControl.status",
  privacy: "privacy.status",
  usage: "usage.overview",
  storage: "storage.overview",
};

const ALL_TABS: readonly NavItem[] = [
  ...NAV_GROUPS.flatMap((g) => g.items),
  ABOUT_NAV_ITEM,
];

const TAB_META_BY_ID: Readonly<Partial<Record<SettingsTab, SettingsTabMeta>>> =
  Object.fromEntries([
    ...NAV_GROUPS.flatMap((g) =>
      g.items.map((item) => [
        item.id,
        { id: item.id, labelKey: item.labelKey, groupKey: g.groupKey },
      ]),
    ),
    [
      ABOUT_NAV_ITEM.id,
      {
        id: ABOUT_NAV_ITEM.id,
        labelKey: ABOUT_NAV_ITEM.labelKey,
        labelDefault: "关于",
      },
    ],
  ]);

interface LocateSettingRequest {
  readonly id: string;
  readonly tab: SettingsTab;
  readonly label: string;
  readonly sectionLabel: string | null;
  readonly layeredAdvanced?: boolean;
  readonly nonce: number;
}

type SearchSelectableItem =
  | { readonly kind: "match"; readonly match: SettingsSearchMatch }
  | { readonly kind: "tab"; readonly tab: SettingsTab };

export function SettingsModal() {
  const { t } = useTranslation();

  const open = useSettingsStore((s) => s.settingsOpen);
  const { mounted, closing } = usePresence(open, 160);
  const closeSettings = useSettingsStore((s) => s.closeSettings);
  const openArchivedModal = useSettingsStore((s) => s.openArchivedModal);
  const activeTab = useSettingsStore((s) => s.activeTab);
  const setActiveTab = useSettingsStore((s) => s.setActiveTab);
  const deniedCommands = useSessionStore((s) => s.deniedCommands);
  // Keyboard shortcuts are meaningless on touch-first devices (iPhone / iPad).
  const coarsePointer = useIsCoarsePointer();
  const isTabDenied = useCallback(
    (tab: SettingsTab) => {
      if (tab === "shortcuts" && coarsePointer) return true;
      const command = TAB_REQUIRED_COMMAND[tab];
      return command !== undefined && Boolean(deniedCommands[command]);
    },
    [deniedCommands, coarsePointer],
  );
  // A tab the device token cannot use never stays open (e.g. deep link / persisted tab).
  useEffect(() => {
    if (isTabDenied(activeTab)) setActiveTab("general");
  }, [activeTab, isTabDenied, setActiveTab]);

  const theme = useSettingsStore((s) => s.theme);
  const colorTheme = useSettingsStore((s) => s.colorTheme);
  const fontFamily = useSettingsStore((s) => s.fontFamily);
  const codeFontFamily = useSettingsStore((s) => s.codeFontFamily);
  const language = useSettingsStore((s) => s.language);
  const fontSize = useSettingsStore((s) => s.fontSize);
  const showTurnMetrics = useSettingsStore((s) => s.showTurnMetrics);
  const compactStream = useSettingsStore((s) => s.compactStream);
  const canCustomizeTopbar = useConfigKeyWritable("topbar");
  const setTopbarCustomizeOpen = useTopbarStore((s) => s.setCustomizeOpen);
  const defaultCwd = useSettingsStore((s) => s.defaultCwd);
  const autoScroll = useSettingsStore((s) => s.autoScroll);
  const sidebarRatio = useSettingsStore((s) => s.sidebarRatio);
  const updateSettings = useSettingsStore((s) => s.updateSettings);
  const compact = useLayoutMode() === "compact";
  /**
   * Compact (< 700px) splits settings into two pages: the category list and the active
   * tab's content. Opening always lands on the content of `activeTab` (deep links such as
   * `openSettings("models")` show that tab); Back reveals the list. `pushed` slides in from
   * the list, `leaving` slides out over the panel motion, then becomes `list`.
   */
  const [compactPage, setCompactPage] = useState<
    "list" | "content" | "pushed" | "leaving"
  >("content");
  const compactLeaveTimerRef = useRef<number | undefined>(undefined);
  const rootRef = useRef<HTMLDivElement>(null);
  // The root is `fixed inset-0`, so its width is the viewport width.
  const [viewportWidth, setViewportWidth] = useState<number>(1440);
  const [sidebarDragPreview, setSidebarDragPreview] =
    useState<SidebarDragPreview | null>(null);
  const [defaultPermissionMode, setDefaultPermissionMode] =
    useState<PermissionMode>("default");
  const [promptSuggestionEnabled, setPromptSuggestionEnabled] =
    useState<boolean>(true);
  const canSetPromptSuggestion = useConfigKeyWritable("session.promptSuggestion.enabled");
  const canSetPermissionMode = useConfigKeyWritable("permissionMode");
  const [generalLoadError, setGeneralLoadError] = useState<string | null>(
    null,
  );
  const [worktreeDir, setWorktreeDir] = useState<string>(
    FALLBACK_DEFAULT_WORKTREE_DIR,
  );
  const [defaultWorktreeDir, setDefaultWorktreeDir] = useState<string>(
    FALLBACK_DEFAULT_WORKTREE_DIR,
  );
  const [worktreeDirCustomized, setWorktreeDirCustomized] =
    useState<boolean>(false);
  const [defaultUseWorktree, setDefaultUseWorktree] = useState<boolean>(true);
  const [worktreeCleanup, setWorktreeCleanup] =
    useState<WorktreeCleanupConfigView>({
      onDispose: true,
      onArchive: true,
      archivedDays: 7,
      deleteBranch: true,
    });
  const [worktreePruning, setWorktreePruning] = useState<boolean>(false);
  const [worktreePruneStatus, setWorktreePruneStatus] = useState<string | null>(
    null,
  );
  const [navQuery, setNavQuery] = useState("");
  const [selectedSearchIdx, setSelectedSearchIdx] = useState(0);
  const [locateRequest, setLocateRequest] =
    useState<LocateSettingRequest | null>(null);
  const [teamSubTabRequest, setTeamSubTabRequest] = useState<
    { readonly tab: TeamSubTabId; readonly nonce: number } | undefined
  >(undefined);
  const [expandAdvancedNonce, setExpandAdvancedNonce] = useState(0);
  const [generalAdvancedOpen, setGeneralAdvancedOpen] = useState(false);
  const [worktreeCleanupOpen, setWorktreeCleanupOpen] = useState(false);
  const locateNonceRef = useRef(0);
  const navSearchRef = useRef<HTMLInputElement>(null);
  const contentScrollRef = useRef<HTMLDivElement>(null);

  const connectionState = useSessionStore((s) => s.connectionState);
  const openInTargets = useOpenInStore((s) => s.targets);
  const openInDefaultAppId = useOpenInStore((s) => s.defaultAppId);
  const openInConfiguredAppId = useOpenInStore((s) => s.configuredAppId);
  const setDefaultOpenInApp = useOpenInStore((s) => s.setDefaultApp);
  const refreshOpenIn = useOpenInStore((s) => s.refresh);
  const setCwd = useSessionStore((s) => s.setCwd);
  const sessions = useSessionStore((s) => s.sessions);
  const sessionTitles = useSessionStore((s) => s.sessionTitles);
  const hasMessagesBySession = useSessionStore((s) => s.hasMessagesBySession);

  const archivedCount = useMemo(
    () =>
      open
        ? sessions.filter(
            (s) =>
              s.archived &&
              !s.parentSessionId &&
              isVisibleThreadSession(s, { sessionTitles, hasMessagesBySession }),
          ).length
        : 0,
    [open, sessions, sessionTitles, hasMessagesBySession],
  );

  useEffect(() => {
    if (!open) {
      return;
    }
    if (connectionState === "connected") {
      void refreshOpenIn(false);
    }
    window.clearTimeout(compactLeaveTimerRef.current);
    setCompactPage("content");
  }, [open]);

  useEffect(() => () => window.clearTimeout(compactLeaveTimerRef.current), []);

  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!mounted || !root) {
      return;
    }
    setViewportWidth(root.clientWidth);
    const observer = new ResizeObserver(() => setViewportWidth(root.clientWidth));
    observer.observe(root);
    return () => observer.disconnect();
  }, [mounted]);

  const showCompactContent = useCallback(() => {
    if (!compact) {
      return;
    }
    window.clearTimeout(compactLeaveTimerRef.current);
    setCompactPage((page) => (page === "list" || page === "leaving" ? "pushed" : page));
  }, [compact]);

  const showCompactList = () => {
    window.clearTimeout(compactLeaveTimerRef.current);
    setCompactPage("leaving");
    compactLeaveTimerRef.current = window.setTimeout(
      () => setCompactPage("list"),
      PANEL_MOTION_MS,
    );
  };

  useEffect(() => {
    if (!open) {
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape" && !e.defaultPrevented) {
        if (
          useSettingsStore.getState().archivedModalOpen ||
          document.querySelector(
            '[data-ui-dialog], [role="alertdialog"], [role="menu"], [role="listbox"], [data-radix-popper-content-wrapper], [data-closing="true"]',
          )
        ) {
          return;
        }
        e.preventDefault();
        closeSettings();
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "f") {
        e.preventDefault();
        navSearchRef.current?.focus();
        navSearchRef.current?.select();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, closeSettings]);

  useEffect(() => {
    if (!mounted) {
      setNavQuery("");
      setLocateRequest(null);
      setSelectedSearchIdx(0);
    }
  }, [mounted]);

  // Reset highlighted search index when query changes
  useEffect(() => {
    setSelectedSearchIdx(0);
    if (!navQuery.trim()) {
      setLocateRequest(null);
    }
  }, [navQuery]);

  // Scroll to and pulse-highlight the located setting item in the right pane
  useEffect(() => {
    if (!open || !locateRequest || activeTab !== locateRequest.tab) {
      return;
    }

    let cancelled = false;
    let rafId = 0;
    let clearTimer: ReturnType<typeof setTimeout> | null = null;
    let followUpTimer: ReturnType<typeof setTimeout> | null = null;
    let highlightedEl: HTMLElement | null = null;
    let attempts = 0;
    const maxAttempts = 20;

    const triggerHighlight = (rawEl: HTMLElement) => {
      // Any folded section (Advanced / Tools…) opens itself when search lands inside it.
      const closedDisclosure = rawEl.closest<HTMLElement>(
        '.ui-disclosure[data-open="false"]',
      );
      const toggle = closedDisclosure?.previousElementSibling;
      const opened =
        toggle instanceof HTMLButtonElement &&
        toggle.getAttribute("aria-expanded") === "false";
      if (opened) toggle.click();
      const el =
        closedDisclosure && !opened && !locateRequest.layeredAdvanced
          ? (closedDisclosure.parentElement ?? rawEl)
          : rawEl;
      highlightedEl = el;
      el.scrollIntoView({ behavior: "smooth", block: "center" });
      el.removeAttribute("data-setting-located");
      // Force reflow so re-clicking the same item replays the pulse
      void el.offsetWidth;
      el.setAttribute("data-setting-located", "true");

      if (opened || locateRequest.layeredAdvanced) {
        // Re-center once the disclosure expansion transition settles
        followUpTimer = setTimeout(() => {
          if (!cancelled) {
            el.scrollIntoView({ behavior: "smooth", block: "center" });
          }
        }, 210);
      }

      clearTimer = setTimeout(() => {
        el.removeAttribute("data-setting-located");
      }, 1500);
    };

    const tryFind = () => {
      if (cancelled) return;
      const root = contentScrollRef.current;
      if (root) {
        const escapedId =
          typeof CSS !== "undefined" && typeof CSS.escape === "function"
            ? CSS.escape(locateRequest.id)
            : locateRequest.id.replace(/["\\]/g, "\\$&");
        const target = root.querySelector<HTMLElement>(
          `[data-setting-id="${escapedId}"]`,
        );
        if (target) {
          triggerHighlight(target);
          return;
        }
      }
      attempts += 1;
      if (attempts < maxAttempts) {
        rafId = requestAnimationFrame(tryFind);
      }
    };

    rafId = requestAnimationFrame(tryFind);

    return () => {
      cancelled = true;
      cancelAnimationFrame(rafId);
      if (clearTimer) clearTimeout(clearTimer);
      if (followUpTimer) clearTimeout(followUpTimer);
      highlightedEl?.removeAttribute("data-setting-located");
    };
  }, [open, activeTab, locateRequest]);

  const jumpToSearchMatch = useCallback(
    (match: SettingsSearchMatch) => {
      const nextNonce = locateNonceRef.current + 1;
      locateNonceRef.current = nextNonce;
      setActiveTab(match.tab);
      if (match.teamSubTab) {
        setTeamSubTabRequest({ tab: match.teamSubTab, nonce: nextNonce });
      }
      if (match.layeredAdvanced) {
        setExpandAdvancedNonce(nextNonce);
      }
      if (
        match.tab === "general" &&
        (match.id.startsWith("general.compaction.") ||
          match.id.startsWith("general.promptCache.") ||
          match.id === "general.daemon" ||
          match.id.startsWith("general.cli."))
      ) {
        setGeneralAdvancedOpen(true);
      }
      setLocateRequest({
        id: match.id,
        tab: match.tab,
        label: match.label,
        sectionLabel: match.sectionLabel,
        layeredAdvanced: match.layeredAdvanced,
        nonce: nextNonce,
      });
      showCompactContent();
    },
    [setActiveTab, showCompactContent],
  );

  const locateSettingId = useSettingsStore((s) => s.locateSettingId);
  useEffect(() => {
    if (!open || !locateSettingId) return;
    const match = settingsMatchById(locateSettingId, (key, defaultValue) =>
      defaultValue !== undefined ? t(key, { defaultValue }) : t(key),
    );
    useSettingsStore.getState().clearLocateSetting();
    if (match) jumpToSearchMatch(match);
  }, [open, locateSettingId, jumpToSearchMatch, t]);

  const jumpToTab = useCallback(
    (tab: SettingsTab, firstMatch?: SettingsSearchMatch) => {
      if (firstMatch) {
        jumpToSearchMatch(firstMatch);
        return;
      }
      setLocateRequest(null);
      setActiveTab(tab);
      contentScrollRef.current?.scrollTo({ top: 0, behavior: "smooth" });
      showCompactContent();
    },
    [jumpToSearchMatch, setActiveTab, showCompactContent],
  );

  useEffect(() => {
    if (!open || activeTab !== "general" || connectionState !== "connected") {
      return;
    }
    let cancelled = false;
    setGeneralLoadError(null);
    const onLoadError = (err: unknown) => {
      if (!cancelled) setGeneralLoadError(formatUserError(err));
    };
    void getCoreClient()
      .query<{ key: string }, { value?: unknown } | unknown>({
        name: "config.get",
        params: { key: "permissionMode" },
      })
      .then((res) => {
        if (cancelled) return;
        const raw =
          res && typeof res === "object" && "value" in res
            ? (res as { value?: unknown }).value
            : res;
        if (
          raw === "review" ||
          raw === "default" ||
          raw === "auto" ||
          raw === "turbo"
        ) {
          setDefaultPermissionMode(raw);
        }
      })
      .catch(() => {
        // Backend may not expose permissionMode config yet.
      });
    void getCoreClient()
      .query<{ key: string }, { value?: unknown } | unknown>({
        name: "config.get",
        params: { key: "session.promptSuggestion.enabled" },
      })
      .then((res) => {
        if (cancelled) return;
        const raw =
          res && typeof res === "object" && "value" in res
            ? (res as { value?: unknown }).value
            : res;
        if (typeof raw === "boolean") {
          setPromptSuggestionEnabled(raw);
        }
      })
      .catch(onLoadError);
    const unsubConfig = getCoreClient().onEvent((ev) => {
      if (ev.topic !== "config.updated") return;
      const payload = ev.payload as {
        key?: string;
        value?: unknown;
        unset?: boolean;
      };
      if (
        payload?.key === "session.promptSuggestion.enabled" &&
        typeof payload.value === "boolean"
      ) {
        setPromptSuggestionEnabled(payload.value);
      }
      if (payload?.key === "defaultUseWorktree") {
        if (typeof payload.value === "boolean") {
          setDefaultUseWorktree(payload.value);
        } else if (payload.unset) {
          setDefaultUseWorktree(true);
        }
      }
      if (
        payload?.key === "worktree.cleanup.onDispose" ||
        payload?.key === "worktree.cleanup.onArchive" ||
        payload?.key === "worktree.cleanup.archivedDays" ||
        payload?.key === "worktree.cleanup.deleteBranch"
      ) {
        void fetchWorktreeCleanupConfig()
          .then((cfg) => {
            if (!cancelled) setWorktreeCleanup(cfg);
          })
          .catch(onLoadError);
      }
    });
    void fetchGlobalDefaultUseWorktree()
      .then((enabled) => {
        if (!cancelled) setDefaultUseWorktree(enabled);
      })
      .catch(onLoadError);
    void fetchWorktreeCleanupConfig()
      .then((cfg) => {
        if (!cancelled) setWorktreeCleanup(cfg);
      })
      .catch(onLoadError);
    void fetchGlobalWorktreeDir()
      .then((res) => {
        if (cancelled) return;
        setWorktreeDir(res.value);
        setDefaultWorktreeDir(res.defaultValue);
        setWorktreeDirCustomized(res.customized);
      })
      .catch(() => {
        // Keep built-in fallback default.
      });
    return () => {
      cancelled = true;
      unsubConfig();
    };
  }, [open, activeTab, connectionState]);

  const normalizedNavQuery = navQuery.trim().toLowerCase();
  const queryTokens = useMemo(
    () => tokenizeSearchQuery(navQuery),
    [navQuery],
  );

  const matchedItemsByTab = useMemo(
    () =>
      matchSettingsItemsByTab(
        navQuery,
        (key, defaultValue) =>
          defaultValue !== undefined ? t(key, { defaultValue }) : t(key),
        TAB_META_BY_ID,
      ),
    [navQuery, t],
  );

  const filteredNavGroups = useMemo(() => {
    if (queryTokens.length === 0) {
      return NAV_GROUPS.map((g) => ({
        groupKey: g.groupKey,
        items: g.items
          .filter((item) => !isTabDenied(item.id))
          .map((item) => ({
            item,
            labelMatched: false,
            matches: [] as readonly SettingsSearchMatch[],
          })),
      }));
    }

    return NAV_GROUPS.map((group) => {
      const groupTitle = t(group.groupKey).toLowerCase();
      const matchedItems = group.items.flatMap((item) => {
        if (isTabDenied(item.id)) return [];
        const label = t(item.labelKey).toLowerCase();
        const tabHaystack = `${label} ${item.id.toLowerCase()} ${groupTitle}`;
        const labelMatched = queryTokens.every((tok) =>
          tabHaystack.includes(tok),
        );
        const matches = matchedItemsByTab.get(item.id) ?? [];
        if (!labelMatched && matches.length === 0) return [];
        return [{ item, labelMatched, matches }];
      });
      return { groupKey: group.groupKey, items: matchedItems };
    }).filter((g) => g.items.length > 0);
  }, [queryTokens, matchedItemsByTab, t, isTabDenied]);

  const aboutNavMatch = useMemo(() => {
    if (queryTokens.length === 0) {
      return {
        visible: true,
        labelMatched: false,
        matches: [] as readonly SettingsSearchMatch[],
      };
    }
    const aboutLabel = t(ABOUT_NAV_ITEM.labelKey, {
      defaultValue: "关于",
    }).toLowerCase();
    const aboutHaystack = `${aboutLabel} ${ABOUT_NAV_ITEM.id}`;
    const labelMatched = queryTokens.every((tok) =>
      aboutHaystack.includes(tok),
    );
    const matches = matchedItemsByTab.get(ABOUT_NAV_ITEM.id) ?? [];
    return {
      visible: labelMatched || matches.length > 0,
      labelMatched,
      matches,
    };
  }, [queryTokens, matchedItemsByTab, t]);

  const selectableSearchResults = useMemo<readonly SearchSelectableItem[]>(() => {
    if (queryTokens.length === 0) return [];
    const list: SearchSelectableItem[] = [];
    for (const group of filteredNavGroups) {
      for (const entry of group.items) {
        if (entry.matches.length > 0) {
          for (const match of entry.matches) {
            list.push({ kind: "match", match });
          }
        } else {
          list.push({ kind: "tab", tab: entry.item.id });
        }
      }
    }
    if (aboutNavMatch.visible) {
      if (aboutNavMatch.matches.length > 0) {
        for (const match of aboutNavMatch.matches) {
          list.push({ kind: "match", match });
        }
      } else {
        list.push({ kind: "tab", tab: ABOUT_NAV_ITEM.id });
      }
    }
    return list;
  }, [queryTokens, filteredNavGroups, aboutNavMatch]);

  const effectiveSearchIdx =
    selectableSearchResults.length === 0
      ? -1
      : Math.min(selectedSearchIdx, selectableSearchResults.length - 1);

  const activeSearchEntry =
    effectiveSearchIdx >= 0
      ? selectableSearchResults[effectiveSearchIdx]
      : undefined;

  if (!mounted) {
    return null;
  }

  const renderHighlightedLabel = (text: string) => {
    if (queryTokens.length === 0) return text;
    const lower = text.toLowerCase();
    // Pick the earliest matching token occurrence to highlight cleanly
    let bestIdx = -1;
    let bestLen = 0;
    for (const tok of queryTokens) {
      const idx = lower.indexOf(tok);
      if (idx >= 0 && (bestIdx < 0 || idx < bestIdx || (idx === bestIdx && tok.length > bestLen))) {
        bestIdx = idx;
        bestLen = tok.length;
      }
    }
    if (bestIdx < 0) return text;
    const before = text.slice(0, bestIdx);
    const match = text.slice(bestIdx, bestIdx + bestLen);
    const after = text.slice(bestIdx + bestLen);
    return (
      <>
        {before}
        <mark className="rounded-[3px] bg-[var(--brand-soft)] px-0.5 text-[var(--brand)]">
          {match}
        </mark>
        {after}
      </>
    );
  };

  const renderMatchPathLabel = (match: SettingsSearchMatch): string | null => {
    const parts: string[] = [];
    if (match.sectionLabel) {
      parts.push(match.sectionLabel);
    }
    if (match.layeredAdvanced) {
      parts.push(t("settings.layered.advancedToggle"));
    }
    return parts.length > 0 ? parts.join(" · ") : null;
  };

  const activeTabMeta = ALL_TABS.find((tab) => tab.id === activeTab);
  const effectiveSidebarMax = getEffectiveSidebarMax(viewportWidth);
  const settingsNavMin = Math.min(effectiveSidebarMax, 240);
  const resolvedNavWidth = Math.min(
    effectiveSidebarMax,
    Math.max(
      settingsNavMin,
      resolveProportionalSidebarWidth(
        sidebarRatio,
        viewportWidth,
        effectiveSidebarMax,
      ),
    ),
  );
  const settingsNavWidth = sidebarDragPreview
    ? Math.min(effectiveSidebarMax, Math.max(settingsNavMin, sidebarDragPreview.width))
    : resolvedNavWidth;
  const activeTabLabel = activeTabMeta
    ? activeTabMeta.id === "about"
      ? t(activeTabMeta.labelKey, { defaultValue: "关于" })
      : t(activeTabMeta.labelKey)
    : "";
  const activeLocateBreadcrumb =
    locateRequest && locateRequest.tab === activeTab ? locateRequest : null;

  const languageOptions: readonly { value: LanguagePref; label: string }[] = [
    { value: "system", label: t("settings.general.languageSystem") },
    { value: "zh-CN", label: "简体中文" },
    { value: "en", label: "English" },
  ];

  return (
    <div
      ref={rootRef}
      role="region"
      aria-label={t("settings.title")}
      data-blocking-overlay={open ? "true" : undefined}
      data-closing={closing ? "true" : undefined}
      inert={closing || undefined}
      className="ui-page-in fixed inset-0 z-40 flex bg-[var(--bg)]"
    >
      <div
        className={
          compact
            ? "relative min-h-0 w-full overflow-hidden"
            : "flex min-h-0 w-full"
        }
      >
        {/* Left Navigation — replaces the app sidebar in place, matching its responsive width & drag resize.
            Compact: the full-width list page under the content page. */}
        <nav
          style={compact ? undefined : { width: settingsNavWidth }}
          data-nav-state={
            compact
              ? compactPage === "list" || compactPage === "leaving"
                ? "top"
                : compactPage === "pushed"
                  ? "under"
                  : "buried"
              : undefined
          }
          inert={
            (compact && compactPage !== "list" && compactPage !== "leaving") ||
            undefined
          }
          className={cn(
            "flex flex-col bg-[var(--bg-sidebar)] px-3 select-none",
            compact
              ? "ui-nav-page absolute inset-0 pb-[calc(0.75rem+var(--safe-bottom))]"
              : "shrink-0 pb-3",
          )}
        >
          {compact ? (
            <NavBar
              title={t("settings.title")}
              className="-mx-3 mb-2"
              actions={
                <IconButton
                  label={t("settings.close")}
                  onClick={closeSettings}
                  className="touch-target"
                >
                  <X className="size-4" strokeWidth={1.5} />
                </IconButton>
              }
            />
          ) : (
            <>
              {/* 76px clearance for macOS traffic lights */}
              <div
                data-window-drag-region
                className="flex h-11 shrink-0 items-center pl-[76px]"
              />
              <button
                type="button"
                onClick={closeSettings}
                className="mb-2 flex h-7.5 w-full cursor-pointer items-center gap-2 rounded-[7px] px-2.5 text-left text-[12.5px] text-[var(--fg-muted)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)]"
              >
                <ArrowLeft className="size-[15px] shrink-0" strokeWidth={1.5} />
                <span className="truncate">{t("settings.back")}</span>
              </button>
            </>
          )}

          <div className="ui-search-box mb-2.5 flex h-[30px] shrink-0 items-center gap-1.5 rounded-[7.5px] pr-1 pl-2.5">
            <Search
              className="size-3.5 shrink-0 text-[var(--fg-subtle)]"
              strokeWidth={1.5}
            />
            <input
              ref={navSearchRef}
              type="text"
              value={navQuery}
              onChange={(e) => setNavQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === "Escape" && navQuery) {
                  e.preventDefault();
                  e.stopPropagation();
                  setNavQuery("");
                } else if (
                  e.key === "ArrowDown" &&
                  selectableSearchResults.length > 0
                ) {
                  e.preventDefault();
                  setSelectedSearchIdx(
                    (prev) => (prev + 1) % selectableSearchResults.length,
                  );
                } else if (
                  e.key === "ArrowUp" &&
                  selectableSearchResults.length > 0
                ) {
                  e.preventDefault();
                  setSelectedSearchIdx(
                    (prev) =>
                      (prev - 1 + selectableSearchResults.length) %
                      selectableSearchResults.length,
                  );
                } else if (e.key === "Enter" && activeSearchEntry) {
                  e.preventDefault();
                  if (activeSearchEntry.kind === "match") {
                    jumpToSearchMatch(activeSearchEntry.match);
                  } else {
                    jumpToTab(activeSearchEntry.tab);
                  }
                }
              }}
              placeholder={t("settings.searchPlaceholder")}
              aria-label={t("settings.searchPlaceholder")}
              className="h-full min-w-0 flex-1 bg-transparent text-[12px] text-[var(--fg)] placeholder:text-[var(--fg-subtle)] focus:outline-none"
            />
            {navQuery && (
              <IconButton
                small
                label={t("models.clearSearch")}
                onClick={() => {
                  setNavQuery("");
                  navSearchRef.current?.focus();
                }}
              >
                <X className="size-3" strokeWidth={1.5} />
              </IconButton>
            )}
          </div>

          <div className="flex-1 space-y-3 overflow-y-auto pt-0.5">
            {filteredNavGroups.length === 0 && !aboutNavMatch.visible ? (
              <div className="px-2.5 py-6 text-center text-[12px] text-[var(--fg-subtle)]">
                {t("settings.searchEmpty")}
              </div>
            ) : (
              <>
                {filteredNavGroups.map((group) => (
                  <div key={group.groupKey} className="space-y-0.5">
                    <div className="px-2.5 pb-0.5 text-[10.5px] font-medium tracking-[0.01em] text-[var(--fg-subtle)]">
                      {t(group.groupKey)}
                    </div>
                    {group.items.map(({ item: tab, labelMatched, matches }) => {
                      const Icon = tab.icon;
                      const active = activeTab === tab.id;
                      const isKeyboardSelectedTab =
                        normalizedNavQuery.length > 0 &&
                        matches.length === 0 &&
                        activeSearchEntry?.kind === "tab" &&
                        activeSearchEntry.tab === tab.id;
                      return (
                        <div key={tab.id} className="space-y-0.5">
                          <button
                            type="button"
                            onClick={() =>
                              jumpToTab(
                                tab.id,
                                !labelMatched && matches.length > 0
                                  ? matches[0]
                                  : undefined,
                              )
                            }
                            className={cn(
                              "flex h-7.5 w-full cursor-pointer items-center gap-2 rounded-[7px] px-2.5 text-left text-[12.5px] tracking-[-0.005em] transition-colors duration-[120ms]",
                              compact && "h-11 text-[14px]",
                              active || isKeyboardSelectedTab
                                ? "bg-[var(--selected)] font-medium text-[var(--fg)]"
                                : "font-normal text-[var(--fg-muted)] hover:bg-[var(--hover)] hover:text-[var(--fg)]",
                            )}
                          >
                            <Icon
                              className="size-[15px] shrink-0"
                              strokeWidth={1.5}
                            />
                            <span className="min-w-0 flex-1 truncate">
                              {renderHighlightedLabel(t(tab.labelKey))}
                            </span>
                            {matches.length > 0 && (
                              <span className="shrink-0 font-mono text-[10.5px] tabular-nums text-[var(--fg-subtle)]">
                                {matches.length}
                              </span>
                            )}
                          </button>
                          {matches.length > 0 && (
                            <div className="space-y-0.5 pb-1">
                              {matches.map((match) => {
                                const pathLabel = renderMatchPathLabel(match);
                                const isLocated =
                                  locateRequest?.id === match.id &&
                                  activeTab === match.tab;
                                const isKeyboardSelected =
                                  activeSearchEntry?.kind === "match" &&
                                  activeSearchEntry.match.id === match.id;
                                return (
                                  <button
                                    key={match.id}
                                    type="button"
                                    onClick={() => jumpToSearchMatch(match)}
                                    className={cn(
                                      "flex w-full cursor-pointer flex-col rounded-[6px] py-1 pr-2 pl-6 text-left transition-colors duration-[120ms]",
                                      isLocated
                                        ? "bg-[var(--brand-soft)] text-[var(--fg)]"
                                        : isKeyboardSelected
                                          ? "bg-[var(--selected)] text-[var(--fg)]"
                                          : "text-[var(--fg-muted)] hover:bg-[var(--hover)] hover:text-[var(--fg)]",
                                    )}
                                  >
                                    <span className="truncate text-[12px] leading-4 font-normal">
                                      {renderHighlightedLabel(match.label)}
                                    </span>
                                    {pathLabel && (
                                      <span className="mt-0.5 truncate text-[10.5px] leading-3.5 text-[var(--fg-subtle)]">
                                        {renderHighlightedLabel(pathLabel)}
                                      </span>
                                    )}
                                  </button>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                ))}

                {aboutNavMatch.visible && (
                  <div className="space-y-0.5">
                    {filteredNavGroups.length > 0 && (
                      <div
                        aria-hidden="true"
                        className="my-2 mx-2 h-px bg-[var(--border)]"
                      />
                    )}
                    <button
                      type="button"
                      onClick={() =>
                        jumpToTab(
                          ABOUT_NAV_ITEM.id,
                          !aboutNavMatch.labelMatched &&
                            aboutNavMatch.matches.length > 0
                            ? aboutNavMatch.matches[0]
                            : undefined,
                        )
                      }
                      className={cn(
                        "flex h-7.5 w-full cursor-pointer items-center gap-2 rounded-[7px] px-2.5 text-left text-[12.5px] tracking-[-0.005em] transition-colors duration-[120ms]",
                        compact && "h-11 text-[14px]",
                        activeTab === ABOUT_NAV_ITEM.id ||
                          (normalizedNavQuery.length > 0 &&
                            aboutNavMatch.matches.length === 0 &&
                            activeSearchEntry?.kind === "tab" &&
                            activeSearchEntry.tab === ABOUT_NAV_ITEM.id)
                          ? "bg-[var(--selected)] font-medium text-[var(--fg)]"
                          : "font-normal text-[var(--fg-muted)] hover:bg-[var(--hover)] hover:text-[var(--fg)]",
                      )}
                    >
                      <Info
                        className="size-[15px] shrink-0"
                        strokeWidth={1.5}
                      />
                      <span className="min-w-0 flex-1 truncate">
                        {renderHighlightedLabel(t(ABOUT_NAV_ITEM.labelKey))}
                      </span>
                      {aboutNavMatch.matches.length > 0 && (
                        <span className="shrink-0 font-mono text-[10.5px] tabular-nums text-[var(--fg-subtle)]">
                          {aboutNavMatch.matches.length}
                        </span>
                      )}
                    </button>
                    {aboutNavMatch.matches.length > 0 && (
                      <div className="space-y-0.5 pb-1">
                        {aboutNavMatch.matches.map((match) => {
                          const isLocated =
                            locateRequest?.id === match.id &&
                            activeTab === match.tab;
                          const isKeyboardSelected =
                            activeSearchEntry?.kind === "match" &&
                            activeSearchEntry.match.id === match.id;
                          return (
                            <button
                              key={match.id}
                              type="button"
                              onClick={() => jumpToSearchMatch(match)}
                              className={cn(
                                "flex w-full cursor-pointer flex-col rounded-[6px] py-1 pr-2 pl-7 text-left transition-colors duration-[120ms]",
                                isLocated
                                  ? "bg-[var(--brand-soft)] text-[var(--fg)]"
                                  : isKeyboardSelected
                                    ? "bg-[var(--selected)] text-[var(--fg)]"
                                    : "text-[var(--fg-muted)] hover:bg-[var(--hover)] hover:text-[var(--fg)]",
                              )}
                            >
                              <span className="truncate text-[12px] leading-4 font-normal">
                                {renderHighlightedLabel(match.label)}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}
              </>
            )}
          </div>
          <UpdateIndicator className="mt-1.5" />
        </nav>

        {!compact && (
        <SidebarResizer
          width={settingsNavWidth}
          maxWidth={effectiveSidebarMax}
          onPreview={setSidebarDragPreview}
          onCommit={(w) => {
            setSidebarDragPreview(null);
            const clamped = Math.min(
              effectiveSidebarMax,
              Math.max(settingsNavMin, w),
            );
            updateSettings({
              sidebarWidth: clamped,
              sidebarRatio: resolveSidebarRatio(clamped, viewportWidth),
            });
          }}
          onReset={() => {
            setSidebarDragPreview(null);
            updateSettings({
              sidebarWidth: SIDEBAR_DEFAULT,
              sidebarRatio: SIDEBAR_DEFAULT_RATIO,
            });
          }}
          onCollapse={() => {
            setSidebarDragPreview(null);
            updateSettings({
              sidebarWidth: settingsNavMin,
              sidebarRatio: resolveSidebarRatio(settingsNavMin, viewportWidth),
            });
          }}
          onCancel={() => setSidebarDragPreview(null)}
        />
        )}

        {/* Right Content */}
        {(!compact || compactPage !== "list") && (
        <div
          data-nav-state={
            compact ? (compactPage === "leaving" ? "leaving" : "top") : undefined
          }
          data-nav-pushed={compact && compactPage === "pushed" ? "true" : undefined}
          className={cn(
            "flex min-h-0 min-w-0 flex-1 flex-col bg-[var(--bg)]",
            compact && "ui-nav-page absolute inset-0",
          )}
        >
          {compact ? (
            <NavBar
              title={activeTabLabel}
              back={showCompactList}
              actions={
                <IconButton
                  label={t("settings.close")}
                  onClick={closeSettings}
                  className="touch-target"
                >
                  <X className="size-4" strokeWidth={1.5} />
                </IconButton>
              }
            />
          ) : (
          <header
            data-window-drag-region
            className="flex h-11 shrink-0 items-center justify-between gap-3 pr-6 pl-8"
          >
            <div className="flex min-w-0 items-center gap-1.5">
              <h2 className="shrink-0 text-[14px] font-medium leading-5 tracking-[-0.01em] text-[var(--fg)]">
                {activeTabLabel}
              </h2>
              {activeLocateBreadcrumb && (
                <div className="ui-fade-in flex min-w-0 items-center gap-1 text-[12.5px] text-[var(--fg-muted)]">
                  {activeLocateBreadcrumb.sectionLabel && (
                    <>
                      <ChevronRight
                        className="size-3.5 shrink-0 text-[var(--fg-subtle)]"
                        strokeWidth={1.5}
                      />
                      <span className="truncate">
                        {activeLocateBreadcrumb.sectionLabel}
                      </span>
                    </>
                  )}
                  <ChevronRight
                    className="size-3.5 shrink-0 text-[var(--fg-subtle)]"
                    strokeWidth={1.5}
                  />
                  <span className="truncate font-medium text-[var(--brand)]">
                    {activeLocateBreadcrumb.label}
                  </span>
                </div>
              )}
            </div>
            <IconButton
              label={t("settings.close")}
              shortcut="Esc"
              onClick={closeSettings}
            >
              <X className="size-4" strokeWidth={1.5} />
            </IconButton>
          </header>
          )}

          <div
            ref={contentScrollRef}
            className={cn(
              "min-h-0 flex-1",
              compact
                ? "px-4 pt-3 pb-[calc(1rem+var(--safe-bottom))] [&_[data-setting-id]]:flex-wrap"
                : "px-8 pb-8 pt-3",
              activeTab === "models" || activeTab === "roles" || activeTab === "plugins"
                ? "flex flex-col overflow-hidden"
                : "overflow-y-auto [scrollbar-gutter:stable]",
            )}
          >
            {activeTab === "models" && (
              <div
                data-setting-id="models.services"
                className="flex min-h-0 flex-1 flex-col"
              >
                <ModelsSettingsTab />
              </div>
            )}
            {activeTab === "roles" && (
              <div
                data-setting-id="roles.agents"
                className="flex min-h-0 flex-1 flex-col"
              >
                <RolesSettingsTab mode="global" />
              </div>
            )}
            {activeTab === "plugins" && (
              <div
                key={`plugins-${locateRequest?.tab === "plugins" ? locateRequest.nonce : 0}`}
                data-setting-id="plugins.list"
                className="flex min-h-0 flex-1 flex-col"
              >
                <PluginsSettingsTab />
              </div>
            )}

            {activeTab !== "models" && activeTab !== "roles" && activeTab !== "plugins" && (
              <div className="w-full">
                {activeTab === "defaultModels" && <DefaultModelsSettingsTab />}
                {activeTab === "instructions" && (
                  <GlobalInstructionsSettingsTab />
                )}
                {activeTab === "team" && (
                  <TeamSettingsTab
                    requestedSubTab={teamSubTabRequest}
                    expandAdvancedNonce={expandAdvancedNonce}
                  />
                )}
                {activeTab === "tools" && (
                  <ToolsSettingsTab
                    expandAdvancedNonce={expandAdvancedNonce}
                  />
                )}
                {activeTab === "notifications" && (
                  <div>
                    <LayeredConfigTab namespace="notifications" />
                    <NotificationChannelsSection />
                  </div>
                )}
                {activeTab === "unattended" && (
                  <LayeredConfigTab namespace="unattended" />
                )}
                {activeTab === "mcp" && (
                  <div data-setting-id="mcp.servers">
                    <GlobalMcpSettingsTab />
                  </div>
                )}
                {activeTab === "skills" && (
                  <div
                    key={`skills-${locateRequest?.tab === "skills" ? locateRequest.nonce : 0}`}
                    data-setting-id="skills.list"
                  >
                    <GlobalSkillsSettingsTab />
                  </div>
                )}
                {activeTab === "memory" && <MemorySettingsTab />}
                {activeTab === "privacy" && <PrivacySettingsTab />}
                {activeTab === "usage" && <UsageSettingsTab requestedSetting={locateRequest} />}
                {activeTab === "storage" && <StorageSettingsTab />}

                {activeTab === "general" && (
                  <div className="space-y-5">
                    {generalLoadError && (
                      <div
                        role="alert"
                        className="rounded-lg border border-[var(--border)] bg-[var(--danger)]/10 px-3 py-2 text-[12px] text-[var(--fg)]"
                      >
                        {generalLoadError}
                      </div>
                    )}
                    {/* Section 1: Appearance & Display */}
                    <section>
                      <div className="mb-2 text-[11.5px] font-medium text-[var(--fg-subtle)]">
                        {t("settings.general.appearance")}
                      </div>
                      <div className="rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] shadow-[var(--shadow-card)]">
                        {/* Theme Row */}
                        <div
                          data-setting-id="general.theme"
                          className="flex items-center justify-between gap-4 px-4 py-3"
                        >
                          <div className="min-w-0">
                            <div className="text-[13px] font-medium text-[var(--fg)]">
                              {t("settings.general.themeLabel")}
                            </div>
                            <div className="mt-0.5 text-[11.5px] text-[var(--fg-muted)]">
                              {t("settings.general.themeHint")}
                            </div>
                          </div>
                          <SegmentedControl<ThemeMode>
                            ariaLabel={t("settings.general.themeLabel")}
                            value={theme}
                            onValueChange={(next) =>
                              updateSettings({ theme: next })
                            }
                            options={[
                              {
                                value: "system",
                                label: t("settings.general.themeSystem"),
                                icon: <Monitor strokeWidth={1.5} />,
                              },
                              {
                                value: "dark",
                                label: t("settings.general.themeDark"),
                                icon: <Moon strokeWidth={1.5} />,
                              },
                              {
                                value: "light",
                                label: t("settings.general.themeLight"),
                                icon: <Sun strokeWidth={1.5} />,
                              },
                            ]}
                          />
                        </div>

                        {/* Built-in Color Theme Presets */}
                        <div
                          data-setting-id="general.colorTheme"
                          className="flex items-center justify-between gap-4 px-4 py-3"
                        >
                          <div className="min-w-0">
                            <div className="text-[13px] font-medium text-[var(--fg)]">
                              {t("settings.general.colorThemeLabel")}
                            </div>
                            <div className="mt-0.5 text-[11.5px] text-[var(--fg-muted)]">
                              {t("settings.general.colorThemeHint")}
                            </div>
                          </div>
                          <ThemePresetPicker
                            value={colorTheme}
                            mode={theme}
                            onChange={(next) =>
                              updateSettings({ colorTheme: next })
                            }
                          />
                        </div>

                        {/* Language Row */}
                        <div
                          data-setting-id="general.language"
                          className="flex items-center justify-between gap-4 px-4 py-3"
                        >
                          <div className="min-w-0">
                            <div className="text-[13px] font-medium text-[var(--fg)]">
                              {t("settings.general.languageLabel")}
                            </div>
                            <div className="mt-0.5 text-[11.5px] text-[var(--fg-muted)]">
                              {t("settings.general.languageHint")}
                            </div>
                          </div>
                          <Select
                            aria-label={t("settings.general.languageLabel")}
                            value={language}
                            options={languageOptions}
                            onValueChange={(next) =>
                              updateSettings({ language: next })
                            }
                            className="w-[148px]"
                          />
                        </div>

                        {/* Interface + Code Font (either may follow the other) */}
                        <FontSettings
                          fontFamily={fontFamily}
                          codeFontFamily={codeFontFamily}
                          onChange={updateSettings}
                        />

                        {/* Text Density Row */}
                        <div
                          data-setting-id="general.textDensity"
                          className="flex items-center justify-between gap-4 px-4 py-3"
                        >
                          <div className="min-w-0">
                            <div className="text-[13px] font-medium text-[var(--fg)]">
                              {t("settings.general.textDensity")}
                            </div>
                            <div className="mt-0.5 text-[11.5px] text-[var(--fg-muted)]">
                              {t("settings.general.textDensityHint")}
                            </div>
                          </div>
                          <SegmentedControl<FontSizeScale>
                            ariaLabel={t("settings.general.textDensity")}
                            value={fontSize}
                            onValueChange={(next) =>
                              updateSettings({ fontSize: next })
                            }
                            options={[
                              {
                                value: "compact",
                                label: t("settings.general.densityCompact"),
                              },
                              {
                                value: "default",
                                label: t("settings.general.densityDefault"),
                              },
                              {
                                value: "comfortable",
                                label: t("settings.general.densityComfortable"),
                              },
                            ]}
                          />
                        </div>

                        {canCustomizeTopbar && (
                          <div
                            data-setting-id="general.topbar"
                            className="flex items-center justify-between gap-4 px-4 py-3"
                          >
                            <div className="min-w-0">
                              <div className="text-[13px] font-medium text-[var(--fg)]">
                                {t("topbarLayout.settingLabel")}
                              </div>
                              <div className="mt-0.5 text-[11.5px] text-[var(--fg-muted)]">
                                {t("topbarLayout.settingHint")}
                              </div>
                            </div>
                            <Button
                              variant="secondary"
                              size="sm"
                              className="shrink-0"
                              onClick={() => setTopbarCustomizeOpen(true)}
                            >
                              {t("topbarLayout.customize")}
                            </Button>
                          </div>
                        )}
                      </div>
                    </section>

                    {/* Section 2: Conversation & Default Permissions */}
                    <section>
                      <div className="mb-2 text-[11.5px] font-medium text-[var(--fg-subtle)]">
                        {t("settings.general.behaviorSection")}
                      </div>
                      <div className="rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] shadow-[var(--shadow-card)]">
                        {/* Conversation Display Mode Row */}
                        <div
                          data-setting-id="general.conversationDisplay"
                          className="flex items-center justify-between gap-4 px-4 py-3"
                        >
                          <div className="min-w-0">
                            <div className="text-[13px] font-medium text-[var(--fg)]">
                              {t("settings.general.conversationDisplay")}
                            </div>
                            <div className="mt-0.5 text-[11.5px] text-[var(--fg-muted)]">
                              {t("settings.general.conversationDisplayHint")}
                            </div>
                          </div>
                          <SegmentedControl<"compact" | "detailed">
                            ariaLabel={t("settings.general.conversationDisplay")}
                            value={compactStream ? "compact" : "detailed"}
                            onValueChange={(next) =>
                              updateSettings({ compactStream: next === "compact" })
                            }
                            options={[
                              {
                                value: "compact",
                                label: t("settings.general.displayCompact"),
                              },
                              {
                                value: "detailed",
                                label: t("settings.general.displayDetailed"),
                              },
                            ]}
                          />
                        </div>

                        {/* Show Turn Metrics Row */}
                        <div
                          data-setting-id="general.showTurnMetrics"
                          className="flex items-center justify-between gap-4 px-4 py-3"
                        >
                          <div className="min-w-0">
                            <div className="text-[13px] font-medium text-[var(--fg)]">
                              {t("settings.general.showTurnMetrics")}
                            </div>
                            <div className="mt-0.5 text-[11.5px] text-[var(--fg-muted)]">
                              {t("settings.general.showTurnMetricsHint")}
                            </div>
                          </div>
                          <Switch
                            checked={showTurnMetrics}
                            onCheckedChange={(checked) =>
                              updateSettings({ showTurnMetrics: checked })
                            }
                            aria-label={t("settings.general.showTurnMetrics")}
                          />
                        </div>

                        {/* Auto-scroll */}
                        <div
                          data-setting-id="general.autoScroll"
                          className="flex items-center justify-between gap-4 px-4 py-3"
                        >
                          <div className="min-w-0">
                            <div className="text-[13px] font-medium text-[var(--fg)]">
                              {t("settings.general.autoScroll")}
                            </div>
                            <div className="mt-0.5 text-[11.5px] text-[var(--fg-muted)]">
                              {t("settings.general.autoScrollHint")}
                            </div>
                          </div>
                          <Switch
                            checked={autoScroll}
                            onCheckedChange={(checked) =>
                              updateSettings({ autoScroll: checked })
                            }
                            aria-label={t("settings.general.autoScroll")}
                          />
                        </div>

                        {/* Prompt Suggestions */}
                        <div
                          data-setting-id="general.promptSuggestion"
                          className="flex items-center justify-between gap-4 px-4 py-3"
                        >
                          <div className="min-w-0">
                            <div className="text-[13px] font-medium text-[var(--fg)]">
                              {t("settings.general.promptSuggestion")}
                            </div>
                            <div className="mt-0.5 text-[11.5px] text-[var(--fg-muted)]">
                              {t("settings.general.promptSuggestionHint")}
                            </div>
                            {!canSetPromptSuggestion && (
                              <p className="mt-1 text-[11.5px] text-[var(--fg-subtle)]">
                                {t("settings.remote.configReadOnlyHint")}
                              </p>
                            )}
                          </div>
                          <Switch
                            checked={promptSuggestionEnabled}
                            disabled={!canSetPromptSuggestion}
                            onCheckedChange={(checked) => {
                              const prev = promptSuggestionEnabled;
                              setPromptSuggestionEnabled(checked);
                              if (connectionState === "connected") {
                                void getCoreClient()
                                  .dispatch({
                                    name: "config.set",
                                    payload: {
                                      key: "session.promptSuggestion.enabled",
                                      value: checked,
                                    },
                                  })
                                  .catch((err) => {
                                    setPromptSuggestionEnabled(prev);
                                    toast.error(formatUserError(err, t));
                                  });
                              }
                            }}
                            aria-label={t("settings.general.promptSuggestion")}
                          />
                        </div>

                        {/* Default Permission Mode */}
                        <div
                          data-setting-id="general.defaultPermissionMode"
                          className="flex items-center justify-between gap-4 px-4 py-3"
                        >
                          <div className="min-w-0">
                            <div className="text-[13px] font-medium text-[var(--fg)]">
                              {t("settings.general.defaultPermissionMode")}
                            </div>
                            <div className="mt-0.5 text-[11.5px] text-[var(--fg-muted)]">
                              {t("settings.general.defaultPermissionModeHint")}
                            </div>
                            {!canSetPermissionMode && (
                              <p className="mt-1 text-[11.5px] text-[var(--fg-subtle)]">
                                {t("settings.remote.configReadOnlyHint")}
                              </p>
                            )}
                          </div>
                          <PermissionPicker
                            triggerVariant="select"
                            side="bottom"
                            align="end"
                            disabled={!canSetPermissionMode}
                            value={defaultPermissionMode}
                            onChange={(next) => {
                              const prev = defaultPermissionMode;
                              setDefaultPermissionMode(next);
                              window.dispatchEvent(
                                new CustomEvent(PERMISSION_MODE_CHANGED_EVENT, {
                                  detail: next,
                                }),
                              );
                              if (connectionState === "connected") {
                                void getCoreClient()
                                  .dispatch({
                                    name: "config.set",
                                    payload: {
                                      key: "permissionMode",
                                      value: next,
                                    },
                                  })
                                  .catch((err) => {
                                    setDefaultPermissionMode(prev);
                                    window.dispatchEvent(
                                      new CustomEvent(PERMISSION_MODE_CHANGED_EVENT, {
                                        detail: prev,
                                      }),
                                    );
                                    toast.error(formatUserError(err, t));
                                  });
                              }
                            }}
                          />
                        </div>

                        {/* Archived Threads */}
                        <div
                          data-setting-id="general.archivedThreads"
                          className="flex items-center justify-between gap-4 px-4 py-3"
                        >
                          <div className="min-w-0">
                            <div className="text-[13px] font-medium text-[var(--fg)]">
                              {t("settings.general.archivedThreadsLabel")}
                            </div>
                            <div className="mt-0.5 text-[11.5px] text-[var(--fg-muted)]">
                              {t("settings.general.archivedThreadsHint")}
                            </div>
                          </div>
                          {archivedCount > 0 ? (
                            <Button
                              variant="secondary"
                              size="sm"
                              onClick={openArchivedModal}
                              className="shrink-0 tabular-nums"
                            >
                              {t("settings.general.archivedThreadsManage", {
                                count: archivedCount,
                              })}
                            </Button>
                          ) : (
                            <span className="shrink-0 text-[12px] text-[var(--fg-subtle)]">
                              {t("settings.general.archivedThreadsEmpty")}
                            </span>
                          )}
                        </div>
                      </div>
                    </section>

                    {/* Section 4: Workspace Paths */}
                    <section>
                      <div className="mb-2 text-[11.5px] font-medium text-[var(--fg-subtle)]">
                        {t("settings.general.pathsSection")}
                      </div>
                      <div className="rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] shadow-[var(--shadow-card)]">
                        {/* Default Workspace */}
                        <div
                          data-setting-id="general.defaultWorkspace"
                          className="space-y-2.5 px-4 py-3.5"
                        >
                          <div>
                            <div className="text-[13px] font-medium text-[var(--fg)]">
                              {t("settings.general.defaultWorkspace")}
                            </div>
                            <p className="mt-0.5 text-[11.5px] text-[var(--fg-muted)]">
                              {t("settings.general.defaultWorkspaceHint")}
                            </p>
                          </div>
                          <PathPicker
                            kind="folder"
                            value={defaultCwd === "." ? "" : defaultCwd}
                            placeholder={t(
                              "settings.general.defaultWorkspaceAuto",
                            )}
                            ariaLabel={t("settings.general.defaultWorkspace")}
                            onChange={(picked) => {
                              updateSettings({ defaultCwd: picked });
                              setCwd(picked);
                            }}
                            onReset={
                              defaultCwd !== "."
                                ? () => {
                                    updateSettings({ defaultCwd: "." });
                                    setCwd(".");
                                  }
                                : undefined
                            }
                          />
                        </div>

                        {/* Default External Open App */}
                        <div
                          data-setting-id="general.defaultOpenApp"
                          className="flex items-center justify-between gap-4 px-4 py-3.5"
                        >
                          <div className="min-w-0">
                            <div className="text-[13px] font-medium text-[var(--fg)]">
                              {t("settings.general.defaultOpenApp")}
                            </div>
                            <p className="mt-0.5 text-[11.5px] text-[var(--fg-muted)]">
                              {t("settings.general.defaultOpenAppHint")}
                            </p>
                          </div>
                          <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                              <Button
                                variant="secondary"
                                size="sm"
                                aria-label={t("settings.general.defaultOpenApp")}
                                className="shrink-0 gap-1.5"
                              >
                                {(() => {
                                  const current = openInTargets.find(
                                    (item) => item.id === openInDefaultAppId,
                                  );
                                  return (
                                    <>
                                      <OpenInAppIcon
                                        appId={openInDefaultAppId}
                                        category={current?.category}
                                        className="size-4"
                                      />
                                      <span className="max-w-[160px] truncate">
                                        {current
                                          ? getOpenInTargetLabel(current, t)
                                          : openInDefaultAppId}
                                      </span>
                                    </>
                                  );
                                })()}
                                <ChevronDown className="size-3.5 text-[var(--fg-muted)]" />
                              </Button>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent align="end" className="min-w-[220px]">
                              {groupOpenInTargets(openInTargets).map((group, index) => (
                                <Fragment key={group.category}>
                                  {index > 0 ? <DropdownMenuSeparator /> : null}
                                  <DropdownMenuGroup>
                                    <DropdownMenuLabel>
                                      {getOpenInCategoryLabel(group.category, t)}
                                    </DropdownMenuLabel>
                                    {group.items.map((item) => (
                                      <DropdownMenuItem
                                        key={item.id}
                                        onSelect={() => {
                                          void setDefaultOpenInApp(item.id);
                                        }}
                                      >
                                        <OpenInAppIcon
                                          appId={item.id}
                                          category={item.category}
                                          iconDataUrl={item.iconDataUrl}
                                          className="size-4"
                                        />
                                        <span className="flex-1 truncate">
                                          {getOpenInTargetLabel(item, t)}
                                        </span>
                                        {item.id === openInDefaultAppId ? (
                                          <Check
                                            className="size-3.5 text-[var(--fg-muted)]"
                                            aria-label={t("openIn.defaultBadge")}
                                          />
                                        ) : null}
                                      </DropdownMenuItem>
                                    ))}
                                  </DropdownMenuGroup>
                                </Fragment>
                              ))}
                              {openInConfiguredAppId ? (
                                <>
                                  <DropdownMenuSeparator />
                                  <DropdownMenuItem
                                    onSelect={() => {
                                      void setDefaultOpenInApp(null);
                                    }}
                                  >
                                    {t("settings.general.defaultOpenAppReset")}
                                  </DropdownMenuItem>
                                </>
                              ) : null}
                            </DropdownMenuContent>
                          </DropdownMenu>
                        </div>

                        {/* Default Worktree Directory */}
                        <div
                          data-setting-id="general.worktreeDir"
                          className="space-y-2.5 px-4 py-3.5"
                        >
                          <div>
                            <div className="text-[13px] font-medium text-[var(--fg)]">
                              {t("settings.general.worktreeDir")}
                            </div>
                            <p className="mt-0.5 text-[11.5px] text-[var(--fg-muted)]">
                              {t("settings.general.worktreeDirHint")}
                            </p>
                          </div>
                          <PathPicker
                            kind="folder"
                            value={worktreeDirCustomized ? worktreeDir : ""}
                            placeholder={defaultWorktreeDir}
                            ariaLabel={t("settings.general.worktreeDir")}
                            resetLabel={t("settings.general.worktreeDirReset")}
                            onChange={(picked) => {
                              setWorktreeDir(picked);
                              void updateGlobalWorktreeDir(picked)
                                .then((res) => {
                                  setWorktreeDir(res.value);
                                  setDefaultWorktreeDir(res.defaultValue);
                                  setWorktreeDirCustomized(res.customized);
                                })
                                .catch(() => {});
                            }}
                            onReset={
                              worktreeDirCustomized
                                ? () => {
                                    setWorktreeDir(defaultWorktreeDir);
                                    setWorktreeDirCustomized(false);
                                    void updateGlobalWorktreeDir("")
                                      .then((res) => {
                                        setWorktreeDir(res.value);
                                        setDefaultWorktreeDir(res.defaultValue);
                                        setWorktreeDirCustomized(res.customized);
                                      })
                                      .catch(() => {});
                                  }
                                : undefined
                            }
                          />
                        </div>

                        {/* Default Use Isolated Worktree */}
                        <div
                          data-setting-id="general.defaultUseWorktree"
                          className="flex items-center justify-between gap-4 px-4 py-3.5"
                        >
                          <div className="min-w-0">
                            <div className="text-[13px] font-medium text-[var(--fg)]">
                              {t("settings.general.defaultUseWorktree")}
                            </div>
                            <p className="mt-0.5 text-[11.5px] text-[var(--fg-muted)]">
                              {t("settings.general.defaultUseWorktreeHint")}
                            </p>
                          </div>
                          <Switch
                            checked={defaultUseWorktree}
                            aria-label={t("settings.general.defaultUseWorktree")}
                            onCheckedChange={(checked) => {
                              setDefaultUseWorktree(checked);
                              void updateGlobalDefaultUseWorktree(checked)
                                .then((saved) => setDefaultUseWorktree(saved))
                                .catch(() => {});
                            }}
                          />
                        </div>

                        {/* Worktree cleanup policy (folded by default; search auto-expands) */}
                        <button
                          type="button"
                          onClick={() => setWorktreeCleanupOpen((v) => !v)}
                          aria-expanded={worktreeCleanupOpen}
                          className="m-2 flex cursor-pointer items-center gap-1 rounded-[6px] px-1.5 py-1 text-[12px] font-medium text-[var(--fg-subtle)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-soft)]"
                        >
                          <ChevronRight
                            className={cn(
                              "size-3.5 transition-transform duration-[160ms] ease-[var(--ease)]",
                              worktreeCleanupOpen && "rotate-90",
                            )}
                            strokeWidth={1.5}
                          />
                          <span>{t("settings.general.worktreeCleanupPolicy")}</span>
                        </button>
                        <div
                          className="ui-disclosure"
                          data-open={worktreeCleanupOpen}
                        >
                        <div className="ui-disclosure-inner" inert={!worktreeCleanupOpen || undefined}>
                        <div className="border-t border-[var(--border)]">
                        {/* Worktree Auto-Cleanup on Dispose */}
                        <div
                          data-setting-id="general.worktreeCleanupOnDispose"
                          className="flex items-center justify-between gap-4 px-4 py-3.5"
                        >
                          <div className="min-w-0">
                            <div className="text-[13px] font-medium text-[var(--fg)]">
                              {t("settings.general.worktreeCleanupOnDispose")}
                            </div>
                            <p className="mt-0.5 text-[11.5px] text-[var(--fg-muted)]">
                              {t("settings.general.worktreeCleanupOnDisposeHint")}
                            </p>
                          </div>
                          <Switch
                            checked={worktreeCleanup.onDispose}
                            aria-label={t("settings.general.worktreeCleanupOnDispose")}
                            onCheckedChange={(checked) => {
                              setWorktreeCleanup((prev) => ({
                                ...prev,
                                onDispose: checked,
                              }));
                              void updateWorktreeCleanupSetting(
                                "worktree.cleanup.onDispose",
                                checked,
                              )
                                .then((saved) => {
                                  if (typeof saved === "boolean") {
                                    setWorktreeCleanup((prev) => ({
                                      ...prev,
                                      onDispose: saved,
                                    }));
                                  }
                                })
                                .catch(() => {});
                            }}
                          />
                        </div>

                        {/* Worktree Auto-Cleanup on Archive */}
                        <div
                          data-setting-id="general.worktreeCleanupOnArchive"
                          className="flex items-center justify-between gap-4 px-4 py-3.5"
                        >
                          <div className="min-w-0">
                            <div className="text-[13px] font-medium text-[var(--fg)]">
                              {t("settings.general.worktreeCleanupOnArchive")}
                            </div>
                            <p className="mt-0.5 text-[11.5px] text-[var(--fg-muted)]">
                              {t("settings.general.worktreeCleanupOnArchiveHint")}
                            </p>
                          </div>
                          <Switch
                            checked={worktreeCleanup.onArchive}
                            aria-label={t("settings.general.worktreeCleanupOnArchive")}
                            onCheckedChange={(checked) => {
                              setWorktreeCleanup((prev) => ({
                                ...prev,
                                onArchive: checked,
                              }));
                              void updateWorktreeCleanupSetting(
                                "worktree.cleanup.onArchive",
                                checked,
                              )
                                .then((saved) => {
                                  if (typeof saved === "boolean") {
                                    setWorktreeCleanup((prev) => ({
                                      ...prev,
                                      onArchive: saved,
                                    }));
                                  }
                                })
                                .catch(() => {});
                            }}
                          />
                        </div>

                        {/* Worktree Cleanup Delete Local Branch */}
                        <div
                          data-setting-id="general.worktreeCleanupDeleteBranch"
                          className="flex items-center justify-between gap-4 px-4 py-3.5"
                        >
                          <div className="min-w-0">
                            <div className="text-[13px] font-medium text-[var(--fg)]">
                              {t("settings.general.worktreeCleanupDeleteBranch")}
                            </div>
                            <p className="mt-0.5 text-[11.5px] text-[var(--fg-muted)]">
                              {t("settings.general.worktreeCleanupDeleteBranchHint")}
                            </p>
                          </div>
                          <Switch
                            checked={worktreeCleanup.deleteBranch}
                            aria-label={t("settings.general.worktreeCleanupDeleteBranch")}
                            onCheckedChange={(checked) => {
                              setWorktreeCleanup((prev) => ({
                                ...prev,
                                deleteBranch: checked,
                              }));
                              void updateWorktreeCleanupSetting(
                                "worktree.cleanup.deleteBranch",
                                checked,
                              )
                                .then((saved) => {
                                  if (typeof saved === "boolean") {
                                    setWorktreeCleanup((prev) => ({
                                      ...prev,
                                      deleteBranch: saved,
                                    }));
                                  }
                                })
                                .catch(() => {});
                            }}
                          />
                        </div>

                        {/* Scheduled Cleanup for Archived Worktrees */}
                        <div
                          data-setting-id="general.worktreeCleanupArchivedDays"
                          className="flex items-center justify-between gap-4 px-4 py-3.5"
                        >
                          <div className="min-w-0">
                            <div className="text-[13px] font-medium text-[var(--fg)]">
                              {t("settings.general.worktreeCleanupArchivedDays")}
                            </div>
                            <p className="mt-0.5 text-[11.5px] text-[var(--fg-muted)]">
                              {t("settings.general.worktreeCleanupArchivedDaysHint")}
                            </p>
                          </div>
                          <Select<string>
                            size="sm"
                            aria-label={t("settings.general.worktreeCleanupArchivedDays")}
                            value={String(worktreeCleanup.archivedDays)}
                            onValueChange={(val) => {
                              const parsed = Number.parseInt(val, 10);
                              if (!Number.isInteger(parsed) || parsed < 0) return;
                              setWorktreeCleanup((prev) => ({
                                ...prev,
                                archivedDays: parsed,
                              }));
                              void updateWorktreeCleanupSetting(
                                "worktree.cleanup.archivedDays",
                                parsed,
                              )
                                .then((saved) => {
                                  if (typeof saved === "number") {
                                    setWorktreeCleanup((prev) => ({
                                      ...prev,
                                      archivedDays: saved,
                                    }));
                                  }
                                })
                                .catch(() => {});
                            }}
                            options={(() => {
                              const presetDays = [0, 3, 7, 14, 30];
                              const days = presetDays.includes(
                                worktreeCleanup.archivedDays,
                              )
                                ? presetDays
                                : [...presetDays, worktreeCleanup.archivedDays].sort(
                                    (a, b) => a - b,
                                  );
                              return days.map((d) => ({
                                value: String(d),
                                label:
                                  d === 0
                                    ? t("settings.general.worktreeCleanupDisabled")
                                    : t("settings.general.worktreeCleanupDaysOption", {
                                        count: d,
                                      }),
                              }));
                            })()}
                          />
                        </div>

                        {/* Manual Worktree Prune Action */}
                        <div
                          data-setting-id="general.worktreeCleanupNow"
                          className="flex items-center justify-between gap-4 px-4 py-3.5"
                        >
                          <div className="min-w-0">
                            <div className="text-[13px] font-medium text-[var(--fg)]">
                              {t("settings.general.worktreeCleanupNow")}
                            </div>
                            <p className="mt-0.5 text-[11.5px] text-[var(--fg-muted)]">
                              {worktreePruneStatus ??
                                t("settings.general.worktreeCleanupNowHint")}
                            </p>
                          </div>
                          <Button
                            variant="secondary"
                            size="sm"
                            disabled={worktreePruning}
                            onClick={() => {
                              setWorktreePruning(true);
                              setWorktreePruneStatus(null);
                              void pruneWorktrees({ dryRun: false })
                                .then((res) => {
                                  setWorktreePruneStatus(
                                    res.removed > 0
                                      ? t(
                                          "settings.general.worktreeCleanupResultRemoved",
                                          {
                                            removed: res.removed,
                                            retained: res.retained,
                                          },
                                        )
                                      : t(
                                          "settings.general.worktreeCleanupResultNone",
                                          { retained: res.retained },
                                        ),
                                  );
                                })
                                .catch(() => {
                                  setWorktreePruneStatus(
                                    t("settings.general.worktreeCleanupResultFailed"),
                                  );
                                })
                                .finally(() => {
                                  setWorktreePruning(false);
                                });
                            }}
                          >
                            {worktreePruning
                              ? t("settings.general.worktreeCleanupRunning")
                              : t("settings.general.worktreeCleanupNowAction")}
                          </Button>
                        </div>
                        </div>
                        </div>
                        </div>
                      </div>
                    </section>

                    <PowerSettingsSection />

                    <UpdateSettingsSection />

                    <div className="pt-0.5">
                      <button
                        type="button"
                        onClick={() => setGeneralAdvancedOpen((v) => !v)}
                        aria-expanded={generalAdvancedOpen}
                        className="inline-flex cursor-pointer items-center gap-1 rounded-[6px] px-1.5 py-1 text-[12px] font-medium text-[var(--fg-subtle)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-soft)]"
                      >
                        <ChevronRight
                          className={cn(
                            "size-3.5 transition-transform duration-[160ms] ease-[var(--ease)]",
                            generalAdvancedOpen && "rotate-90",
                          )}
                          strokeWidth={1.5}
                        />
                        <span>{t("settings.general.advancedToggle")}</span>
                      </button>
                      <div
                        className="ui-disclosure"
                        data-open={generalAdvancedOpen}
                      >
                        <div className="ui-disclosure-inner">
                          <div className="space-y-5 pt-2">
                            <PromptCacheSettingsSection />
                            <CompactionSettingsSection />
                            <DaemonSettingsSection />
                            <CliSettingsSection />
                          </div>
                        </div>
                      </div>
                    </div>
                  </div>
                )}

                {activeTab === "shortcuts" && <ShortcutsSettingsTab />}
                {activeTab === "browser" && <BrowserSettingsTab />}
                {activeTab === "runtime" && <RuntimeSettingsTab />}
                {activeTab === "automation" && <AutomationSettingsTab />}
                {activeTab === "changeGate" && <ChangeGateSettingsSection />}
                {activeTab === "remote" && (
                  <RemoteSettingsTab expandAdvancedNonce={expandAdvancedNonce} />
                )}
                {activeTab === "about" && <AboutSettingsTab />}
              </div>
            )}
          </div>
        </div>
        )}
      </div>
    </div>
  );
}
