import type { SettingsTab } from "../store/settings-store.ts";

export type TeamSubTabId = "policies" | "guard" | "profile";

export type TranslateFn = (key: string, defaultValue?: string) => string;

export interface SettingsSearchItemSpec {
  /** Stable DOM anchor ID (`data-setting-id`). */
  readonly id: string;
  readonly tab: SettingsTab;
  readonly labelKey: string;
  readonly labelDefault?: string;
  readonly sectionKey?: string;
  readonly sectionDefault?: string;
  readonly hintKey?: string;
  readonly keywords?: readonly string[];
  readonly teamSubTab?: TeamSubTabId;
  readonly layeredAdvanced?: boolean;
}

export interface SettingsSearchMatch {
  readonly id: string;
  readonly tab: SettingsTab;
  readonly label: string;
  readonly sectionLabel: string | null;
  readonly teamSubTab?: TeamSubTabId;
  readonly layeredAdvanced?: boolean;
  readonly score: number;
}

export interface SettingsTabMeta {
  readonly id: SettingsTab;
  readonly labelKey: string;
  readonly labelDefault?: string;
  readonly groupKey?: string;
}

export const SETTINGS_SEARCH_ITEMS: readonly SettingsSearchItemSpec[] = [
  // ── Privacy ───────────────────────────────────────────────────────────────
  {
    id: "privacy.enabled",
    tab: "privacy",
    sectionKey: "settings.tabs.privacy",
    labelKey: "settings.privacy.enabled",
    hintKey: "settings.privacy.enabledHint",
    keywords: ["privacy", "mask", "redact", "secret", "隐私", "脱敏", "密钥"],
  },
  {
    id: "privacy.preview",
    tab: "privacy",
    sectionKey: "settings.tabs.privacy",
    labelKey: "settings.privacy.preview.title",
    hintKey: "settings.privacy.preview.description",
    keywords: ["test", "preview", "try", "测试", "试一下"],
  },
  {
    id: "privacy.model",
    tab: "privacy",
    sectionKey: "settings.tabs.privacy",
    labelKey: "settings.privacy.model.title",
    hintKey: "settings.privacy.model.description",
    keywords: ["name", "address", "model", "姓名", "地址", "智能识别"],
  },
  {
    id: "privacy.records",
    tab: "privacy",
    sectionKey: "settings.tabs.privacy",
    labelKey: "settings.privacy.records.title",
    hintKey: "settings.privacy.records.description",
    keywords: ["log", "history", "records", "日志", "记录", "脱敏"],
  },
  {
    id: "privacy.terms",
    tab: "privacy",
    sectionKey: "settings.tabs.privacy",
    labelKey: "settings.privacy.lists.terms",
    hintKey: "settings.privacy.lists.termsHint",
    keywords: ["terms", "words", "脱敏词", "词表"],
  },
  {
    id: "privacy.allow",
    tab: "privacy",
    sectionKey: "settings.tabs.privacy",
    labelKey: "settings.privacy.lists.allow",
    hintKey: "settings.privacy.lists.allowHint",
    keywords: ["allow", "whitelist", "放行", "白名单"],
  },
  // ── Usage ─────────────────────────────────────────────────────────────────
  {
    id: "usage.overview",
    tab: "usage",
    sectionKey: "settings.tabs.usage",
    labelKey: "settings.usage.overview.title",
    hintKey: "settings.usage.overview.hint",
    keywords: ["usage", "tokens", "cost", "spend", "price", "money", "用量", "费用", "花费", "消费", "统计", "价格"],
  },
  {
    id: "usage.days",
    tab: "usage",
    sectionKey: "settings.tabs.usage",
    labelKey: "settings.usage.daily.title",
    keywords: ["daily", "day", "chart", "history", "按天", "每日", "趋势", "图表"],
  },
  {
    id: "usage.projects",
    tab: "usage",
    sectionKey: "settings.tabs.usage",
    labelKey: "settings.usage.ranking.projects",
    keywords: ["project", "top", "rank", "项目", "排行"],
  },
  {
    id: "usage.models",
    tab: "usage",
    sectionKey: "settings.tabs.usage",
    labelKey: "settings.usage.ranking.models",
    keywords: ["model", "provider", "source", "top", "模型", "来源", "排行"],
  },
  {
    id: "usage.sessions",
    tab: "usage",
    sectionKey: "settings.tabs.usage",
    labelKey: "settings.usage.ranking.sessions",
    keywords: ["thread", "session", "top", "deleted", "会话", "对话", "排行"],
  },
  // ── Storage ───────────────────────────────────────────────────────────────
  {
    id: "storage.overview",
    tab: "storage",
    sectionKey: "settings.tabs.storage",
    labelKey: "settings.storage.overview.title",
    hintKey: "settings.storage.overview.hint",
    keywords: ["disk", "space", "size", "usage", "磁盘", "空间", "占用", "容量"],
  },
  {
    id: "storage.cleanup",
    tab: "storage",
    sectionKey: "settings.tabs.storage",
    labelKey: "settings.storage.cleanup.title",
    hintKey: "settings.storage.cleanup.hint",
    keywords: ["clean", "delete", "free", "cache", "disk", "清理", "删除", "缓存", "释放空间"],
  },
  {
    id: "storage.automatic",
    tab: "storage",
    sectionKey: "settings.tabs.storage",
    labelKey: "settings.storage.automatic.title",
    hintKey: "settings.storage.automatic.hint",
    keywords: ["retention", "days", "prune", "subagent", "保留", "天数", "自动删除", "子代理"],
  },
  {
    id: "storage.history",
    tab: "storage",
    sectionKey: "settings.tabs.storage",
    labelKey: "settings.storage.history.title",
    hintKey: "settings.storage.history.hint",
    keywords: ["log", "removed", "记录", "已删除"],
  },
  // ── Browser Testing & Multi-Profile ───────────────────────────────────────
  {
    id: "browser.profiles",
    tab: "browser",
    sectionKey: "settings.tabs.browser",
    labelKey: "settings.browser.profilesTitle",
    hintKey: "settings.browser.profilesDesc",
    keywords: ["browser", "profile", "cookie", "snapshot", "login", "浏览器", "档案", "登录态", "快照"],
  },
  {
    id: "browser.rules",
    tab: "browser",
    sectionKey: "settings.tabs.browser",
    labelKey: "settings.browser.rulesTitle",
    hintKey: "settings.browser.rulesDesc",
    keywords: ["browser", "allowlist", "denylist", "localhost", "proxy", "域名", "白名单", "端口", "出口规则"],
  },
  {
    id: "browser.engine",
    tab: "browser",
    sectionKey: "settings.tabs.browser",
    labelKey: "settings.browser.engineTitle",
    hintKey: "settings.browser.engineDesc",
    keywords: ["chrome", "chromium", "cdp", "headless", "engine", "内核", "引擎"],
  },
  // ── General: Appearance & Display ─────────────────────────────────────────
  {
    id: "general.theme",
    tab: "general",
    sectionKey: "settings.general.appearance",
    labelKey: "settings.general.themeLabel",
    hintKey: "settings.general.themeHint",
    keywords: ["dark", "light", "system", "appearance", "mode", "深色", "浅色", "暗黑", "跟随系统"],
  },
  {
    id: "general.colorTheme",
    tab: "general",
    sectionKey: "settings.general.appearance",
    labelKey: "settings.general.colorThemeLabel",
    hintKey: "settings.general.colorThemeHint",
    keywords: [
      "palette",
      "graphite",
      "mint",
      "sage",
      "paper",
      "amber",
      "nord",
      "tokyo",
      "catppuccin",
      "sakura",
      "配色",
      "皮肤",
    ],
  },
  {
    id: "general.language",
    tab: "general",
    sectionKey: "settings.general.appearance",
    labelKey: "settings.general.languageLabel",
    hintKey: "settings.general.languageHint",
    keywords: ["locale", "i18n", "chinese", "english", "zh", "en", "中文", "英文"],
  },
  {
    id: "general.font",
    tab: "general",
    sectionKey: "settings.general.appearance",
    labelKey: "settings.general.fontLabel",
    keywords: ["font", "fontFamily", "codeFontFamily", "mono", "jetbrains", "fira", "pingfang", "代码字体", "界面字体"],
  },
  {
    id: "general.textDensity",
    tab: "general",
    sectionKey: "settings.general.appearance",
    labelKey: "settings.general.textDensity",
    hintKey: "settings.general.textDensityHint",
    keywords: ["fontSize", "scale", "compact", "comfortable", "字号", "紧凑", "舒适"],
  },
  {
    id: "general.topbar",
    tab: "general",
    sectionKey: "settings.general.appearance",
    labelKey: "topbarLayout.settingLabel",
    hintKey: "topbarLayout.settingHint",
    keywords: ["topbar", "toolbar", "buttons", "customize", "layout", "顶栏", "工具栏", "按钮", "布局", "自定义"],
  },
  {
    id: "general.conversationDisplay",
    tab: "general",
    sectionKey: "settings.general.appearance",
    labelKey: "settings.general.conversationDisplay",
    hintKey: "settings.general.conversationDisplayHint",
    keywords: ["compactStream", "detailed", "compact", "对话流", "详细", "紧凑模式", "全部展开"],
  },
  {
    id: "general.showTurnMetrics",
    tab: "general",
    sectionKey: "settings.general.appearance",
    labelKey: "settings.general.showTurnMetrics",
    hintKey: "settings.general.showTurnMetricsHint",
    keywords: ["token", "cost", "latency", "duration", "用量", "耗时", "费用"],
  },

  // ── General: Context Compaction ───────────────────────────────────────────
  {
    id: "general.compaction.enabled",
    tab: "general",
    sectionKey: "settings.general.compactionSection",
    labelKey: "settings.general.compactionEnabled",
    hintKey: "settings.general.compactionEnabledHint",
    keywords: ["compaction", "compact", "context", "summary", "上下文", "自动压缩"],
  },
  {
    id: "general.compaction.threshold",
    tab: "general",
    sectionKey: "settings.general.compactionSection",
    labelKey: "settings.general.compactionThreshold",
    hintKey: "settings.general.compactionThresholdHint",
    keywords: ["compaction", "threshold", "percent", "阈值"],
  },
  {
    id: "general.compaction.keepRecent",
    tab: "general",
    sectionKey: "settings.general.compactionSection",
    labelKey: "settings.general.compactionKeepRecent",
    hintKey: "settings.general.compactionKeepRecentHint",
    keywords: ["compaction", "keepRecentTokens", "tokens", "保留"],
  },
  {
    id: "general.compaction.smartShakeMode",
    tab: "general",
    sectionKey: "settings.general.compactionSection",
    labelKey: "settings.general.compactionSmartShakeMode",
    hintKey: "settings.general.compactionSmartShakeModeHint",
    keywords: [
      "compaction",
      "smartShake",
      "shake",
      "cache",
      "trim",
      "智能裁剪",
      "缓存",
      "回本",
      "仅记录",
    ],
  },

  // ── General: Prompt Cache ─────────────────────────────────────────────────
  {
    id: "general.promptCache.warming",
    tab: "general",
    sectionKey: "settings.general.promptCacheSection",
    labelKey: "settings.general.promptCacheWarming",
    hintKey: "settings.general.promptCacheWarmingHint",
    keywords: [
      "prompt",
      "cache",
      "warm",
      "warming",
      "keepalive",
      "提示缓存",
      "保温",
      "续租",
    ],
  },
  {
    id: "general.promptCache.retention",
    tab: "general",
    sectionKey: "settings.general.promptCacheSection",
    labelKey: "settings.general.promptCacheRetention",
    hintKey: "settings.general.promptCacheRetentionHint",
    keywords: [
      "prompt",
      "cache",
      "retention",
      "ttl",
      "5m",
      "1h",
      "提示缓存",
      "保留时长",
      "有效期",
    ],
  },

  // ── General: Updates ──────────────────────────────────────────────────────
  {
    id: "general.update",
    tab: "general",
    sectionKey: "settings.general.updateSection",
    labelKey: "settings.general.updateCheck",
    hintKey: "settings.general.updateHint",
    keywords: ["update", "upgrade", "version", "更新", "升级", "版本"],
  },
  {
    id: "general.updateChannel",
    tab: "general",
    sectionKey: "settings.general.updateSection",
    labelKey: "settings.general.updateChannelLabel",
    hintKey: "settings.general.updateChannelHint",
    keywords: ["updates.channel", "stable", "beta", "prerelease", "正式版", "测试版"],
  },
  {
    id: "general.updateAutoCheck",
    tab: "general",
    sectionKey: "settings.general.updateSection",
    labelKey: "settings.general.updateAutoCheckLabel",
    hintKey: "settings.general.updateAutoCheckHint",
    keywords: ["updates.autoCheck", "automatic", "daily", "hourly", "自动检查", "更新提醒"],
  },

  // ── General: Background Service ───────────────────────────────────────────
  {
    id: "general.daemon",
    tab: "general",
    sectionKey: "settings.general.daemonSection",
    labelKey: "settings.general.daemonLabel",
    hintKey: "settings.general.daemonHint",
    keywords: [
      "daemon",
      "background",
      "service",
      "launchd",
      "resident",
      "restart",
      "logs",
      "后台服务",
      "常驻",
      "守护",
      "重启",
      "日志",
    ],
  },
  // ── General: Command-line tool ────────────────────────────────────────────
  {
    id: "general.cli",
    tab: "general",
    sectionKey: "settings.general.cliSection",
    labelKey: "settings.general.cliLabel",
    hintKey: "settings.general.cliHint",
    keywords: ["cli", "terminal", "command", "shell", "path", "命令行", "终端"],
  },
  // ── General: Startup & Sleep (Autostart + Power) ──────────────────────────
  {
    id: "general.autostart.enabled",
    tab: "general",
    sectionKey: "settings.general.powerSection",
    labelKey: "settings.general.autostartEnabled",
    hintKey: "settings.general.autostartEnabledHint",
    keywords: [
      "autostart",
      "startup",
      "boot",
      "login",
      "launch",
      "开机启动",
      "开机自启",
      "开启启动",
      "自动启动",
      "登录启动",
    ],
  },
  {
    id: "general.autostart.minimized",
    tab: "general",
    sectionKey: "settings.general.powerSection",
    labelKey: "settings.general.autostartMinimized",
    hintKey: "settings.general.autostartMinimizedHint",
    keywords: [
      "autostart",
      "minimized",
      "silent",
      "hidden",
      "tray",
      "menubar",
      "静默启动",
      "后台启动",
      "系统托盘",
      "菜单栏",
    ],
  },
  {
    id: "general.power.keepRunning",
    tab: "general",
    sectionKey: "settings.general.powerSection",
    labelKey: "settings.general.powerKeepRunning",
    hintKey: "settings.general.powerKeepRunningHint",
    keywords: ["tray", "background", "close", "quit", "托盘", "后台运行"],
  },
  {
    id: "general.power.preventSleep",
    tab: "general",
    sectionKey: "settings.general.powerSection",
    labelKey: "settings.general.powerPreventSleep",
    hintKey: "settings.general.powerPreventSleepHint",
    keywords: ["sleep", "awake", "caffeinate", "idle", "power", "防休眠", "息屏", "唤醒"],
  },
  {
    id: "general.power.grace",
    tab: "general",
    sectionKey: "settings.general.powerSection",
    labelKey: "settings.general.powerGraceLabel",
    hintKey: "settings.general.powerGraceHint",
    keywords: ["grace", "sleep", "delay", "power", "延迟休眠", "缓冲"],
  },

  // ── General: Interaction & Permissions ────────────────────────────────────
  {
    id: "general.autoScroll",
    tab: "general",
    sectionKey: "settings.general.behaviorSection",
    labelKey: "settings.general.autoScroll",
    hintKey: "settings.general.autoScrollHint",
    keywords: ["scroll", "follow", "bottom", "滚动"],
  },
  {
    id: "general.promptSuggestion",
    tab: "general",
    sectionKey: "settings.general.behaviorSection",
    labelKey: "settings.general.promptSuggestion",
    hintKey: "settings.general.promptSuggestionHint",
    keywords: ["suggestion", "autocomplete", "prompt", "提示建议", "追问"],
  },
  {
    id: "general.defaultPermissionMode",
    tab: "general",
    sectionKey: "settings.general.behaviorSection",
    labelKey: "settings.general.defaultPermissionMode",
    hintKey: "settings.general.defaultPermissionModeHint",
    keywords: ["permissionMode", "review", "default", "auto", "turbo", "approval", "审批", "权限"],
  },
  {
    id: "general.archivedThreads",
    tab: "general",
    sectionKey: "settings.general.behaviorSection",
    labelKey: "settings.general.archivedThreadsLabel",
    hintKey: "settings.general.archivedThreadsHint",
    keywords: ["archive", "archived", "sessions", "threads", "归档", "历史会话"],
  },

  // ── General: Workspace Paths ──────────────────────────────────────────────
  {
    id: "general.defaultWorkspace",
    tab: "general",
    sectionKey: "settings.general.pathsSection",
    labelKey: "settings.general.defaultWorkspace",
    hintKey: "settings.general.defaultWorkspaceHint",
    keywords: ["cwd", "defaultCwd", "folder", "directory", "path", "默认目录", "工作区"],
  },
  {
    id: "general.defaultOpenApp",
    tab: "general",
    sectionKey: "settings.general.pathsSection",
    labelKey: "settings.general.defaultOpenApp",
    hintKey: "settings.general.defaultOpenAppHint",
    keywords: ["open in", "editor", "IDE", "Finder", "terminal", "打开方式", "编辑器"],
  },
  {
    id: "general.worktreeDir",
    tab: "general",
    sectionKey: "settings.general.pathsSection",
    labelKey: "settings.general.worktreeDir",
    hintKey: "settings.general.worktreeDirHint",
    keywords: ["worktree", "git", "branch", "directory", "path", "工作树"],
  },
  {
    id: "general.defaultUseWorktree",
    tab: "general",
    sectionKey: "settings.general.pathsSection",
    labelKey: "settings.general.defaultUseWorktree",
    hintKey: "settings.general.defaultUseWorktreeHint",
    keywords: ["worktree", "isolated", "git", "隔离", "工作树"],
  },
  {
    id: "general.worktreeCleanupOnDispose",
    tab: "general",
    sectionKey: "settings.general.pathsSection",
    labelKey: "settings.general.worktreeCleanupOnDispose",
    hintKey: "settings.general.worktreeCleanupOnDisposeHint",
    keywords: ["worktree", "cleanup", "prune", "dispose", "delete", "清理", "删除"],
  },
  {
    id: "general.worktreeCleanupOnArchive",
    tab: "general",
    sectionKey: "settings.general.pathsSection",
    labelKey: "settings.general.worktreeCleanupOnArchive",
    hintKey: "settings.general.worktreeCleanupOnArchiveHint",
    keywords: ["worktree", "cleanup", "prune", "archive", "清理", "归档"],
  },
  {
    id: "general.worktreeCleanupDeleteBranch",
    tab: "general",
    sectionKey: "settings.general.pathsSection",
    labelKey: "settings.general.worktreeCleanupDeleteBranch",
    hintKey: "settings.general.worktreeCleanupDeleteBranchHint",
    keywords: ["worktree", "cleanup", "branch", "delete", "分支", "清理"],
  },
  {
    id: "general.worktreeCleanupArchivedDays",
    tab: "general",
    sectionKey: "settings.general.pathsSection",
    labelKey: "settings.general.worktreeCleanupArchivedDays",
    hintKey: "settings.general.worktreeCleanupArchivedDaysHint",
    keywords: ["worktree", "cleanup", "prune", "archived", "days", "定时", "清理"],
  },
  {
    id: "general.worktreeCleanupNow",
    tab: "general",
    sectionKey: "settings.general.pathsSection",
    labelKey: "settings.general.worktreeCleanupNow",
    hintKey: "settings.general.worktreeCleanupNowHint",
    keywords: ["worktree", "cleanup", "prune", "now", "立即清理", "孤儿"],
  },

  // ── Shortcuts ─────────────────────────────────────────────────────────────
  {
    id: "shortcuts.workspace",
    tab: "shortcuts",
    labelKey: "settings.shortcuts.groups.workspace",
    keywords: ["shortcut", "keybinding", "hotkey", "newSession", "openFolder", "modelPicker", "快捷键", "热键"],
  },
  {
    id: "shortcuts.navigation",
    tab: "shortcuts",
    labelKey: "settings.shortcuts.groups.navigation",
    keywords: ["shortcut", "keybinding", "commandPalette", "sidebar", "inspector", "快捷键", "命令面板"],
  },
  {
    id: "shortcuts.workflow",
    tab: "shortcuts",
    labelKey: "settings.shortcuts.groups.workflow",
    keywords: ["shortcut", "keybinding", "github", "issues", "quickStart", "工作流"],
  },

  // ── Models ────────────────────────────────────────────────────────────────
  {
    id: "models.services",
    tab: "models",
    labelKey: "models.services",
    keywords: [
      "api key",
      "provider",
      "model",
      "addModel",
      "catalog",
      "openai",
      "anthropic",
      "claude",
      "gemini",
      "deepseek",
      "openrouter",
      "ollama",
      "lmstudio",
      "endpoint",
      "base url",
      "密钥",
      "提供方",
      "模型服务",
      "模型列表",
      "添加模型",
    ],
  },

  // ── Default Models ────────────────────────────────────────────────────────
  {
    id: "defaultModels.default",
    tab: "defaultModels",
    labelKey: "models.tierLabel.default",
    keywords: ["defaultModel", "tier", "slot", "默认模型", "档位"],
  },
  {
    id: "defaultModels.fast",
    tab: "defaultModels",
    labelKey: "models.tierLabel.fast",
    keywords: ["fast", "tier", "slot", "快速模型", "轻量"],
  },
  {
    id: "defaultModels.strong",
    tab: "defaultModels",
    labelKey: "models.tierLabel.strong",
    keywords: ["strong", "tier", "slot", "强力模型", "旗舰"],
  },
  {
    id: "defaultModels.vision",
    tab: "defaultModels",
    labelKey: "models.slotVisionLabel",
    keywords: ["vision", "image", "multimodal", "视觉", "识图", "图片"],
  },
  {
    id: "defaultModels.driverModel",
    tab: "defaultModels",
    labelKey: "models.driverModelLabel",
    keywords: ["secretary", "autopilot", "driver", "秘书", "驾驶", "自动驾驶", "托管"],
  },
  {
    id: "defaultModels.leadCandidates",
    tab: "defaultModels",
    labelKey: "models.leadCandidatesTitle",
    keywords: ["lead", "candidate", "fallback", "team", "主控候选", "模型组"],
  },
  {
    id: "defaultModels.leadOverride",
    tab: "defaultModels",
    labelKey: "models.leadOverrideTitle",
    keywords: ["lead", "override", "allowlist", "model", "单次指定", "主控白名单"],
  },
  {
    id: "defaultModels.redirects",
    tab: "defaultModels",
    labelKey: "models.redirectsTitle",
    keywords: [
      "redirect",
      "route",
      "routing",
      "forward",
      "mapping",
      "model",
      "路由映射",
      "转发",
      "重定向",
      "模型映射",
    ],
  },

  // ── Global Instructions ───────────────────────────────────────────────────
  {
    id: "instructions.globalPrompt",
    tab: "instructions",
    labelKey: "settings.instructions.globalPromptTitle",
    keywords: ["systemPrompt", "prompt", "context", "系统提示词", "全局提示词"],
  },
  {
    id: "instructions.compat",
    tab: "instructions",
    labelKey: "settings.instructions.compatGroup",
    keywords: ["CLAUDE.md", "claude", "compat", "external", "外部指令"],
  },
  {
    id: "instructions.globalRules",
    tab: "instructions",
    labelKey: "settings.instructions.globalRulesTitle",
    keywords: ["AGENTS.md", "rules", "guidelines", "规则文件"],
  },

  // ── Roles ─────────────────────────────────────────────────────────────────
  {
    id: "roles.agents",
    tab: "roles",
    labelKey: "settings.rolesView.subTabAgents",
    keywords: ["coder", "reviewer", "scout", "qa", "agent", "role", "subagent", "角色", "智能体"],
  },

  // ── Team: Policies (LayeredConfigTab) ─────────────────────────────────────
  {
    id: "team.enabled",
    tab: "team",
    sectionKey: "settings.teamView.subTabs.policies",
    labelKey: "settings.layered.team.fields.enabled.label",
    hintKey: "settings.layered.team.fields.enabled.hint",
    keywords: ["team.enabled", "multi-agent", "团队"],
    teamSubTab: "policies",
  },
  {
    id: "team.flow.team",
    tab: "team",
    sectionKey: "settings.teamView.subTabs.policies",
    labelKey: "settings.layered.team.fields.flowTeam.label",
    hintKey: "settings.layered.team.fields.flowTeam.hint",
    keywords: ["team.flow.team", "flow"],
    teamSubTab: "policies",
  },
  {
    id: "team.rigor.default",
    tab: "team",
    sectionKey: "settings.teamView.subTabs.policies",
    labelKey: "settings.layered.team.fields.rigorDefault.label",
    hintKey: "settings.layered.team.fields.rigorDefault.hint",
    keywords: ["team.rigor.default", "rigor", "self", "standard", "strict", "严谨度"],
    teamSubTab: "policies",
  },
  {
    id: "team.guard.enabled",
    tab: "team",
    sectionKey: "settings.teamView.subTabs.policies",
    labelKey: "settings.layered.team.fields.guardEnabled.label",
    hintKey: "settings.layered.team.fields.guardEnabled.hint",
    keywords: ["team.guard.enabled", "guard", "门禁", "防护"],
    teamSubTab: "policies",
  },
  {
    id: "team.watch.enabled",
    tab: "team",
    sectionKey: "settings.teamView.subTabs.policies",
    labelKey: "settings.layered.team.fields.watchEnabled.label",
    hintKey: "settings.layered.team.fields.watchEnabled.hint",
    keywords: ["team.watch.enabled", "watch", "巡检", "监看"],
    teamSubTab: "policies",
  },
  {
    id: "team.isolation.apply",
    tab: "team",
    sectionKey: "settings.teamView.subTabs.policies",
    labelKey: "settings.layered.team.fields.isolationApply.label",
    hintKey: "settings.layered.team.fields.isolationApply.hint",
    keywords: ["team.isolation.apply", "patch", "retain", "worktree", "隔离"],
    teamSubTab: "policies",
  },
  {
    id: "team.maxConcurrent",
    tab: "team",
    sectionKey: "settings.teamView.subTabs.policies",
    labelKey: "settings.layered.team.fields.maxConcurrent.label",
    hintKey: "settings.layered.team.fields.maxConcurrent.hint",
    keywords: ["team.maxConcurrent", "concurrency", "并发"],
    teamSubTab: "policies",
    layeredAdvanced: true,
  },
  ...(["enabled", "slots", "patterns", "exclude"] as const).map((field) => ({
    id: `heavyTasks.${field}`,
    tab: "tools" as const,
    sectionKey: "settings.layered.heavyTasks.title",
    labelKey: `settings.layered.heavyTasks.fields.${field}.label`,
    hintKey: `settings.layered.heavyTasks.fields.${field}.hint`,
    keywords: [`heavyTasks.${field}`, "heavy task", "slot", "build", "test", "重任务", "名额", "编译", "测试"],
  })),
  {
    id: "team.maxEffort",
    tab: "team",
    sectionKey: "settings.teamView.subTabs.policies",
    labelKey: "settings.layered.team.fields.maxEffort.label",
    hintKey: "settings.layered.team.fields.maxEffort.hint",
    keywords: ["team.maxEffort", "thinking", "effort", "推理强度"],
    teamSubTab: "policies",
    layeredAdvanced: true,
  },
  {
    id: "team.subagentAsk",
    tab: "team",
    sectionKey: "settings.teamView.subTabs.policies",
    labelKey: "settings.layered.team.fields.subagentAsk.label",
    hintKey: "settings.layered.team.fields.subagentAsk.hint",
    keywords: ["team.subagentAsk", "ask", "提问"],
    teamSubTab: "policies",
    layeredAdvanced: true,
  },
  {
    id: "team.approvalRouting",
    tab: "team",
    sectionKey: "settings.teamView.subTabs.policies",
    labelKey: "settings.layered.team.fields.approvalRouting.label",
    hintKey: "settings.layered.team.fields.approvalRouting.hint",
    keywords: ["team.approvalRouting", "approval", "审批路由"],
    teamSubTab: "policies",
    layeredAdvanced: true,
  },
  {
    id: "team.watch.enforce",
    tab: "team",
    sectionKey: "settings.teamView.subTabs.policies",
    labelKey: "settings.layered.team.fields.watchEnforce.label",
    hintKey: "settings.layered.team.fields.watchEnforce.hint",
    keywords: ["team.watch.enforce", "watch"],
    teamSubTab: "policies",
    layeredAdvanced: true,
  },
  {
    id: "team.watch.scriptGuard",
    tab: "team",
    sectionKey: "settings.teamView.subTabs.policies",
    labelKey: "settings.layered.team.fields.watchScriptGuard.label",
    hintKey: "settings.layered.team.fields.watchScriptGuard.hint",
    keywords: ["team.watch.scriptGuard", "script"],
    teamSubTab: "policies",
    layeredAdvanced: true,
  },
  {
    id: "team.watch.repeatLimit",
    tab: "team",
    sectionKey: "settings.teamView.subTabs.policies",
    labelKey: "settings.layered.team.fields.watchRepeatLimit.label",
    hintKey: "settings.layered.team.fields.watchRepeatLimit.hint",
    keywords: ["team.watch.repeatLimit", "repeat", "loop", "死循环"],
    teamSubTab: "policies",
    layeredAdvanced: true,
  },
  {
    id: "team.watch.stallMinutes",
    tab: "team",
    sectionKey: "settings.teamView.subTabs.policies",
    labelKey: "settings.layered.team.fields.watchStallMinutes.label",
    hintKey: "settings.layered.team.fields.watchStallMinutes.hint",
    keywords: ["team.watch.stallMinutes", "stall", "timeout", "卡死", "停滞"],
    teamSubTab: "policies",
    layeredAdvanced: true,
  },
  {
    id: "team.maxDepth",
    tab: "team",
    sectionKey: "settings.teamView.subTabs.policies",
    labelKey: "settings.layered.team.fields.maxDepth.label",
    hintKey: "settings.layered.team.fields.maxDepth.hint",
    keywords: ["team.maxDepth", "depth", "嵌套深度"],
    teamSubTab: "policies",
    layeredAdvanced: true,
  },
  {
    id: "team.perCallModel.enabled",
    tab: "team",
    sectionKey: "settings.teamView.subTabs.policies",
    labelKey: "settings.layered.team.fields.perCallModel.label",
    hintKey: "settings.layered.team.fields.perCallModel.hint",
    keywords: ["team.perCallModel.enabled", "model"],
    teamSubTab: "policies",
    layeredAdvanced: true,
  },
  {
    id: "team.showResolvedModel",
    tab: "team",
    sectionKey: "settings.teamView.subTabs.policies",
    labelKey: "settings.layered.team.fields.showResolvedModel.label",
    hintKey: "settings.layered.team.fields.showResolvedModel.hint",
    keywords: ["team.showResolvedModel"],
    teamSubTab: "policies",
    layeredAdvanced: true,
  },
  {
    id: "team.restoreOnRestart",
    tab: "team",
    sectionKey: "settings.teamView.subTabs.policies",
    labelKey: "settings.layered.team.fields.restoreOnRestart.label",
    hintKey: "settings.layered.team.fields.restoreOnRestart.hint",
    keywords: ["team.restoreOnRestart", "restore", "重启恢复"],
    teamSubTab: "policies",
    layeredAdvanced: true,
  },
  {
    id: "team.subtab.guard",
    tab: "team",
    labelKey: "settings.teamView.subTabs.guard",
    keywords: ["guard", "rules", "block", "门禁", "防护规则"],
    teamSubTab: "guard",
  },
  {
    id: "team.subtab.profile",
    tab: "team",
    labelKey: "settings.teamView.subTabs.profile",
    keywords: ["profile", "preset", "团队配置", "方案"],
    teamSubTab: "profile",
  },

  // ── Skills & MCP & Memory & Plugins ───────────────────────────────────────
  {
    id: "skills.list",
    tab: "skills",
    labelKey: "capabilities.skills.title",
    keywords: ["SKILL.md", "skill", "slash", "技能"],
  },
  {
    id: "mcp.servers",
    tab: "mcp",
    labelKey: "capabilities.mcp.title",
    keywords: ["mcp", "stdio", "http", "sse", "server", "tool", "服务器"],
  },
  {
    id: "memory.provider",
    tab: "memory",
    labelKey: "settings.memory.provider",
    keywords: ["MEMORY.md", "memory", "记忆引擎"],
  },
  {
    id: "memory.scoping",
    tab: "memory",
    labelKey: "settings.memory.scoping",
    keywords: ["memory", "scope", "global", "project", "作用域"],
  },
  {
    id: "plugins.list",
    tab: "plugins",
    labelKey: "settings.tabs.plugins",
    keywords: ["plugin", "extension", "github", "issues", "telegram", "插件", "扩展"],
  },

  // ── Notifications ─────────────────────────────────────────────────────────
  {
    id: "notifications.enabled",
    tab: "notifications",
    sectionKey: "settings.layered.notifications.groups.general",
    labelKey: "settings.layered.notifications.fields.enabled.label",
    hintKey: "settings.layered.notifications.fields.enabled.hint",
    keywords: ["notifications.enabled", "alert", "通知开关"],
  },
  {
    id: "notifications.suppressWhenFocused",
    tab: "notifications",
    sectionKey: "settings.layered.notifications.groups.general",
    labelKey: "settings.layered.notifications.fields.suppressWhenFocused.label",
    hintKey: "settings.layered.notifications.fields.suppressWhenFocused.hint",
    keywords: ["notifications.suppressWhenFocused", "focus", "免打扰", "聚焦"],
  },
  {
    id: "notifications.mergeWindowSec",
    tab: "notifications",
    sectionKey: "settings.layered.notifications.groups.general",
    labelKey: "settings.layered.notifications.fields.mergeWindowSec.label",
    hintKey: "settings.layered.notifications.fields.mergeWindowSec.hint",
    keywords: ["notifications.mergeWindowSec", "debounce", "merge", "合并"],
  },
  {
    id: "notifications.sound",
    tab: "notifications",
    sectionKey: "settings.layered.notifications.groups.general",
    labelKey: "settings.layered.notifications.fields.sound.label",
    hintKey: "settings.layered.notifications.fields.sound.hint",
    keywords: ["notifications.sound", "audio", "提示音", "声音"],
  },
  {
    id: "notifications.events.needsInput",
    tab: "notifications",
    sectionKey: "settings.layered.notifications.groups.events",
    labelKey: "settings.layered.notifications.fields.needsInput.label",
    hintKey: "settings.layered.notifications.fields.needsInput.hint",
    keywords: ["notifications.events.needsInput", "approval", "等待输入", "审批"],
  },
  {
    id: "notifications.events.done",
    tab: "notifications",
    sectionKey: "settings.layered.notifications.groups.events",
    labelKey: "settings.layered.notifications.fields.done.label",
    hintKey: "settings.layered.notifications.fields.done.hint",
    keywords: ["notifications.events.done", "complete", "完成"],
  },
  {
    id: "notifications.events.error",
    tab: "notifications",
    sectionKey: "settings.layered.notifications.groups.events",
    labelKey: "settings.layered.notifications.fields.error.label",
    hintKey: "settings.layered.notifications.fields.error.hint",
    keywords: ["notifications.events.error", "fail", "错误", "失败"],
  },
  {
    id: "notifications.events.stalled",
    tab: "notifications",
    sectionKey: "settings.layered.notifications.groups.events",
    labelKey: "settings.layered.notifications.fields.stalled.label",
    hintKey: "settings.layered.notifications.fields.stalled.hint",
    keywords: ["notifications.events.stalled", "stuck", "停滞", "卡住"],
  },
  {
    id: "notifications.events.teamAlert",
    tab: "notifications",
    sectionKey: "settings.layered.notifications.groups.events",
    labelKey: "settings.layered.notifications.fields.teamAlert.label",
    hintKey: "settings.layered.notifications.fields.teamAlert.hint",
    keywords: ["notifications.events.teamAlert", "team", "团队告警"],
  },
  {
    id: "notifications.desktop",
    tab: "notifications",
    sectionKey: "settings.layered.notifications.groups.channels",
    labelKey: "settings.layered.notifications.fields.desktop.label",
    hintKey: "settings.layered.notifications.fields.desktop.hint",
    keywords: ["notifications.desktop", "popup", "banner", "弹窗", "电脑通知", "系统通知"],
  },
  {
    id: "notifications.channels",
    tab: "notifications",
    labelKey: "settings.layered.notifications.groups.channels",
    keywords: ["channel", "telegram", "webhook", "slack", "feishu", "通知渠道", "外部通道"],
  },

  // ── Unattended ────────────────────────────────────────────────────────────
  {
    id: "presence.awayAfterMinutes",
    tab: "unattended",
    sectionKey: "settings.layered.unattended.groups.general",
    labelKey: "settings.layered.unattended.fields.awayAfterMinutes.label",
    hintKey: "settings.layered.unattended.fields.awayAfterMinutes.hint",
    keywords: ["presence.awayAfterMinutes", "presence", "away", "idle", "离开", "在场", "息屏"],
  },
  {
    id: "unattended.autoContinueMax",
    tab: "unattended",
    sectionKey: "settings.layered.unattended.groups.general",
    labelKey: "settings.layered.unattended.fields.autoContinueMax.label",
    hintKey: "settings.layered.unattended.fields.autoContinueMax.hint",
    keywords: ["unattended.autoContinueMax", "continue", "自动继续"],
  },
  {
    id: "unattended.stallNoToolTurns",
    tab: "unattended",
    sectionKey: "settings.layered.unattended.groups.general",
    labelKey: "settings.layered.unattended.fields.stallNoToolTurns.label",
    hintKey: "settings.layered.unattended.fields.stallNoToolTurns.hint",
    keywords: ["unattended.stallNoToolTurns", "stall", "停滞轮数"],
  },
  {
    id: "unattended.preventSleep",
    tab: "unattended",
    sectionKey: "settings.layered.unattended.groups.general",
    labelKey: "settings.layered.unattended.fields.preventSleep.label",
    hintKey: "settings.layered.unattended.fields.preventSleep.hint",
    keywords: ["unattended.preventSleep", "sleep", "awake", "caffeinate", "防休眠"],
  },

  // ── Runtime ───────────────────────────────────────────────────────────────
  {
    id: "runtime.defaultRuntime",
    tab: "runtime",
    labelKey: "settings.runtime.defaultRuntime",
    keywords: ["runtime", "engine", "pi", "claude", "codex", "引擎", "运行时"],
  },
  {
    id: "runtime.modelRouted",
    tab: "runtime",
    labelKey: "settings.runtime.modelRoutedSection",
    hintKey: "settings.runtime.modelRoutedSectionHint",
    keywords: ["antigravity", "agy", "gemini", "model runtime", "模型专用引擎"],
  },
  {
    id: "runtime.capabilities",
    tab: "runtime",
    labelKey: "settings.runtime.capabilitiesTitle",
    keywords: ["capabilities", "resume", "rewind", "steer", "引擎能力"],
  },
  {
    id: "runtime.customSystemPrompt",
    tab: "runtime",
    labelKey: "settings.runtime.customSystemPrompt",
    keywords: ["systemPrompt", "prompt", "系统提示词"],
  },

  // ── Automation ────────────────────────────────────────────────────────────
  {
    id: "automation.schedules",
    tab: "automation",
    labelKey: "automation.schedulesSection",
    keywords: ["cron", "schedule", "timer", "recurring", "定时任务", "计划任务"],
  },
  {
    id: "automation.driverTakeover",
    tab: "automation",
    labelKey: "automation.driverTakeover.section",
    keywords: ["autopilot", "driver", "takeover", "timeout", "自动驾驶", "接手", "超时", "驾驶员"],
  },
  {
    id: "automation.budget",
    tab: "automation",
    labelKey: "automation.globalMaxTokensPerDay",
    keywords: ["token", "budget", "limit", "quota", "预算", "每日上限", "用量上限"],
  },
  {
    id: "automation.hooks",
    tab: "automation",
    labelKey: "automation.hooksSection",
    keywords: ["hook", "safety", "tool.before", "钩子", "安全检查"],
  },

  // ── Change Gate ───────────────────────────────────────────────────────────
  {
    id: "changeGate.sqlScan",
    tab: "changeGate",
    sectionKey: "settings.changeGate.sectionTitle",
    labelKey: "settings.changeGate.sqlScanLabel",
    hintKey: "settings.changeGate.sqlScanHint",
    keywords: ["changeGate", "change gate", "sql", "migration", "destructive", "approval", "改动闸门", "迁移脚本", "破坏性", "批准"],
  },
  {
    id: "changeGate.blocked",
    tab: "changeGate",
    sectionKey: "settings.changeGate.sectionTitle",
    labelKey: "settings.changeGate.blockedPathsLabel",
    hintKey: "settings.changeGate.blockedLabelsLabel",
    keywords: ["blockedPaths", "blockedLabels", "label", "glob", "path", "approval", "需批准", "标签", "路径规则"],
  },

  // ── About ─────────────────────────────────────────────────────────────────
  {
    id: "about.identity",
    tab: "about",
    labelKey: "settings.about.identitySection",
    labelDefault: "应用与服务状态",
    keywords: ["version", "diagnostics", "copyDiagnostics", "core", "github", "source", "license", "源代码", "许可证", "版本", "诊断信息", "服务状态"],
  },
  {
    id: "about.health",
    tab: "about",
    labelKey: "settings.about.healthSection",
    labelDefault: "配置与健康检查",
    keywords: ["doctor", "config", "health", "check", "健康检查", "配置检测"],
  },
  {
    id: "tools.lsp.enabled",
    tab: "tools",
    sectionKey: "settings.layered.tools.groups.intelligence",
    labelKey: "settings.layered.tools.fields.lspEnabled.label",
    hintKey: "settings.layered.tools.fields.lspEnabled.hint",
    keywords: ["lsp", "typescript", "rust-analyzer", "pyright", "gopls", "语言服务", "代码智能"],
  },
  {
    id: "tools.edit.diagnosticsOnEdit",
    tab: "tools",
    sectionKey: "settings.layered.tools.groups.intelligence",
    labelKey: "settings.layered.tools.fields.diagnosticsOnEdit.label",
    hintKey: "settings.layered.tools.fields.diagnosticsOnEdit.hint",
    keywords: ["diagnostics", "lsp", "typecheck", "syntax", "edit", "写后诊断", "类型检查", "报错"],
  },
  {
    id: "tools.lsp.status",
    tab: "tools",
    sectionKey: "settings.layered.tools.groups.intelligence",
    labelKey: "settings.toolsView.lspStatusSection",
    keywords: ["lsp", "server", "status", "typescript", "rust", "python", "go", "语言服务器状态"],
  },
  {
    id: "tools.webSearch.provider",
    tab: "tools",
    sectionKey: "settings.layered.tools.groups.webSearch",
    labelKey: "settings.layered.tools.fields.webSearchProvider.label",
    hintKey: "settings.layered.tools.fields.webSearchProvider.hint",
    keywords: [
      "web_search",
      "search",
      "parallel",
      "exa",
      "tavily",
      "perplexity",
      "brave",
      "searxng",
      "duckduckgo",
      "网页搜索",
      "联网搜索",
      "搜索引擎",
    ],
  },
  {
    id: "tools.webSearch.keyless",
    tab: "tools",
    sectionKey: "settings.layered.tools.groups.webSearch",
    labelKey: "settings.layered.tools.fields.webSearchKeyless.label",
    hintKey: "settings.layered.tools.fields.webSearchKeyless.hint",
    keywords: ["keyless", "public", "mcp", "parallel", "exa", "免密钥", "公共检索"],
  },
  {
    id: "tools.bash.rtk",
    tab: "tools",
    sectionKey: "settings.layered.tools.groups.shellCompaction",
    labelKey: "settings.layered.tools.fields.bashRtk.label",
    hintKey: "settings.layered.tools.fields.bashRtk.hint",
    keywords: [
      "rtk",
      "bash",
      "shell",
      "token",
      "compact",
      "rewrite",
      "savings",
      "精简",
      "压缩",
      "节省",
      "命令输出",
    ],
  },
  {
    id: "tools.inventory",
    tab: "tools",
    labelKey: "settings.toolsView.inventorySection",
    keywords: ["tools", "enable", "disable", "browser", "read", "grep", "bash", "web_search", "工具开关", "内置工具", "核心工具"],
  },
  {
    id: "tools.edit.mode",
    tab: "tools",
    sectionKey: "settings.layered.tools.advancedToggle",
    labelKey: "settings.layered.tools.fields.editMode.label",
    hintKey: "settings.layered.tools.fields.editMode.hint",
    layeredAdvanced: true,
    keywords: ["edit", "hashline", "replace", "patch", "auto", "编辑模式", "锚点", "替换", "补丁"],
  },
  {
    id: "tools.edit.fuzzyMatch",
    tab: "tools",
    sectionKey: "settings.layered.tools.advancedToggle",
    labelKey: "settings.layered.tools.fields.fuzzyMatch.label",
    hintKey: "settings.layered.tools.fields.fuzzyMatch.hint",
    layeredAdvanced: true,
    keywords: ["fuzzy", "indent", "whitespace", "edit", "缩进", "模糊匹配", "容错"],
  },
  {
    id: "tools.edit.enforceSeenLines",
    tab: "tools",
    sectionKey: "settings.layered.tools.advancedToggle",
    labelKey: "settings.layered.tools.fields.enforceSeenLines.label",
    hintKey: "settings.layered.tools.fields.enforceSeenLines.hint",
    layeredAdvanced: true,
    keywords: ["seen", "read", "edit", "guard", "未读行", "先读后改"],
  },
  {
    id: "tools.lsp.idleTimeoutSec",
    tab: "tools",
    sectionKey: "settings.layered.tools.advancedToggle",
    labelKey: "settings.layered.tools.fields.lspIdleTimeoutSec.label",
    hintKey: "settings.layered.tools.fields.lspIdleTimeoutSec.hint",
    layeredAdvanced: true,
    keywords: ["lsp", "idle", "timeout", "memory", "空闲回收", "超时"],
  },
  {
    id: "remote.enabled",
    tab: "remote",
    sectionKey: "settings.remote.listenerSection",
    labelKey: "settings.remote.enableLabel",
    hintKey: "settings.remote.enableHint",
    keywords: [
      "remote",
      "tailscale",
      "mobile",
      "ios",
      "iphone",
      "websocket",
      "远程",
      "手机",
      "移动端",
    ],
  },
  {
    id: "remote.scopes",
    tab: "remote",
    sectionKey: "settings.remote.listenerSection",
    labelKey: "settings.remote.scopesLabel",
    hintKey: "settings.remote.scopesOperateHint",
    keywords: ["scope", "operate", "full", "permission", "allowlist", "权限", "白名单"],
  },
  {
    id: "remote.bind",
    tab: "remote",
    sectionKey: "settings.remote.advancedNetworkToggle",
    labelKey: "settings.remote.bindLabel",
    hintKey: "settings.remote.bindHint",
    layeredAdvanced: true,
    keywords: ["bind", "ip", "interface", "tailscale", "网卡", "网络接口", "绑定", "地址"],
  },
  {
    id: "remote.port",
    tab: "remote",
    sectionKey: "settings.remote.advancedNetworkToggle",
    labelKey: "settings.remote.portLabel",
    hintKey: "settings.remote.portHint",
    layeredAdvanced: true,
    keywords: ["port", "43192", "listen", "端口", "监听端口"],
  },
  {
    id: "remote.fingerprint",
    tab: "remote",
    sectionKey: "settings.remote.advancedNetworkToggle",
    labelKey: "settings.remote.fingerprintLabel",
    hintKey: "settings.remote.fingerprintHint",
    layeredAdvanced: true,
    keywords: ["fingerprint", "identity", "verify", "指纹", "服务指纹"],
  },
  {
    id: "remote.pair",
    tab: "remote",
    sectionKey: "settings.remote.devicesSection",
    labelKey: "settings.remote.pairNewDevice",
    hintKey: "settings.remote.emptyDevicesHint",
    keywords: ["pair", "qr", "qrcode", "code", "scan", "配对", "二维码", "扫码"],
  },
  {
    id: "remote.devices",
    tab: "remote",
    sectionKey: "settings.remote.devicesSection",
    labelKey: "settings.remote.devicesSection",
    keywords: ["device", "rename", "revoke", "token", "ios", "设备", "重命名", "吊销", "令牌"],
  },
  {
    id: "remoteControl",
    tab: "remote",
    sectionKey: "settings.remote.imSection",
    labelKey: "settings.remote.imSection",
    keywords: ["telegram", "wechat", "weixin", "bot", "qr", "im", "chat", "微信", "扫码绑定", "远程控制", "私聊", "群聊", "group"],
  },
  {
    id: "remoteControl.approval",
    tab: "remote",
    sectionKey: "settings.remote.imSection",
    labelKey: "settings.remote.imApprovalLabel",
    hintKey: "settings.remote.imApprovalHint",
    keywords: ["approval", "remoteControl", "risk", "telegram", "wechat", "聊天审批", "低风险", "批准"],
  },
  {
    id: "about.paths",
    tab: "about",
    labelKey: "settings.about.pathsSection",
    labelDefault: "本地数据与配置目录",
    keywords: ["path", "config.yml", "state.sqlite", "directory", "数据目录", "配置路径"],
  },
  {
    id: "about.diagnostics",
    tab: "about",
    labelKey: "settings.about.diagnosticsSection",
    labelDefault: "运行诊断与性能监控",
    keywords: ["perf", "performance", "fps", "memory", "cpu", "hud", "latency", "debug", "log", "性能", "帧率", "内存", "诊断", "调试", "日志"],
  },
];

function translateText(
  t: TranslateFn,
  key: string | undefined,
  defaultValue?: string,
): string {
  if (!key) return "";
  return t(key, defaultValue);
}

export function tokenizeSearchQuery(query: string): readonly string[] {
  return query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter((token) => token.length > 0);
}

/** The search match for one setting, used to deep-link to it. */
export function settingsMatchById(id: string, t: TranslateFn): SettingsSearchMatch | undefined {
  const spec = SETTINGS_SEARCH_ITEMS.find((item) => item.id === id);
  if (!spec) return undefined;
  return {
    id: spec.id,
    tab: spec.tab,
    label: translateText(t, spec.labelKey, spec.labelDefault),
    sectionLabel: spec.sectionKey ? translateText(t, spec.sectionKey, spec.sectionDefault) : null,
    ...(spec.teamSubTab ? { teamSubTab: spec.teamSubTab } : {}),
    ...(spec.layeredAdvanced ? { layeredAdvanced: true } : {}),
    score: 0,
  };
}

/**
 * Find matching settings items grouped by tab for a given search query.
 * Every whitespace-separated token must match at least one searchable field
 * (label, section, hint, keywords, or tab/group metadata).
 */
export function matchSettingsItemsByTab(
  query: string,
  t: TranslateFn,
  tabMetaById: Readonly<Partial<Record<SettingsTab, SettingsTabMeta>>>,
): ReadonlyMap<SettingsTab, readonly SettingsSearchMatch[]> {
  const tokens = tokenizeSearchQuery(query);
  const result = new Map<SettingsTab, SettingsSearchMatch[]>();
  if (tokens.length === 0) {
    return result;
  }

  for (const spec of SETTINGS_SEARCH_ITEMS) {
    const label = translateText(t, spec.labelKey, spec.labelDefault);
    const sectionLabel = spec.sectionKey
      ? translateText(t, spec.sectionKey, spec.sectionDefault)
      : null;
    const hint = translateText(t, spec.hintKey);
    const tabMeta = tabMetaById[spec.tab];
    const tabLabel = tabMeta
      ? translateText(t, tabMeta.labelKey, tabMeta.labelDefault)
      : spec.tab;
    const groupLabel = tabMeta?.groupKey ? translateText(t, tabMeta.groupKey) : "";

    const labelLower = label.toLowerCase();
    const sectionLower = (sectionLabel ?? "").toLowerCase();
    const hintLower = hint.toLowerCase();
    const keywordsLower = (spec.keywords ?? []).join(" ").toLowerCase();
    const contextLower = `${tabLabel} ${groupLabel} ${spec.tab} ${spec.id}`.toLowerCase();

    let score = 0;
    let matchedItemField = false;
    let allTokensMatched = true;

    for (const token of tokens) {
      const inLabel = labelLower.includes(token);
      const inSection = sectionLower.includes(token);
      const inHint = hintLower.includes(token);
      const inKeywords = keywordsLower.includes(token);
      const inContext = contextLower.includes(token);

      if (!inLabel && !inSection && !inHint && !inKeywords && !inContext) {
        allTokensMatched = false;
        break;
      }

      if (inLabel) {
        score += labelLower.startsWith(token) ? 12 : 8;
        matchedItemField = true;
      } else if (inSection) {
        score += 5;
        matchedItemField = true;
      } else if (inKeywords) {
        score += 4;
        matchedItemField = true;
      } else if (inHint) {
        score += 3;
        matchedItemField = true;
      } else if (inContext) {
        score += 1;
      }
    }

    // Only surface an individual item when at least one token matched the item itself
    // (avoids listing every child item when the user only typed the tab name like "General").
    if (!allTokensMatched || !matchedItemField) {
      continue;
    }

    const list = result.get(spec.tab) ?? [];
    list.push({
      id: spec.id,
      tab: spec.tab,
      label,
      sectionLabel:
        sectionLabel && sectionLabel !== label ? sectionLabel : null,
      ...(spec.teamSubTab ? { teamSubTab: spec.teamSubTab } : {}),
      ...(spec.layeredAdvanced ? { layeredAdvanced: true } : {}),
      score,
    });
    result.set(spec.tab, list);
  }

  for (const [, list] of result) {
    list.sort((a, b) => b.score - a.score);
  }

  return result;
}
