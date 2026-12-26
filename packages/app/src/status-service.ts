import { formatTokenCount } from "@mira/ui-api";
import { execFile } from "node:child_process";
import * as os from "node:os";
import type { Kernel, Unsubscribe } from "@mira/kernel";
import type { ModelUsageReport, ModelUsageWindow } from "@mira/model-api";
import { resolveContextTokens, type TokenUsage } from "@mira/runtime-api";
import type { Store } from "@mira/store-api";
import {
  STATUS_CONTRIBUTION_POINT,
  type CommandRegistry,
  type StatusContributorContext,
  type StatusItem,
  type StatusItemContributor,
  type StatusItemGroup,
  type StatusItemMenuItem,
  type StatusItemTone,
  type StatusLineConfig,
  type StatusLinePreset,
  type StatusProgressSegment,
  type StatusSnapshot,
  type StatusUsageDisplayMode,
} from "@mira/ui-api";
import { countSessionAgents } from "./agent-scheduler.ts";
import type { AgentService } from "./agent-service.ts";
import type { LayeredConfigService } from "./config/index.ts";
import { AppError } from "./errors.ts";
import type { GitService } from "./git-service.ts";
import { MEMORY_UPDATED_TOPIC, type MemoryService } from "./memory-service.ts";
import type { MiraConfigStore } from "./mira-config.ts";
import { MODEL_UPDATED_TOPIC, type ModelService } from "./model-service.ts";
import { POWER_CHANGED_TOPIC } from "./power/power-service.ts";
import { BASH_JOBS_CHANGED_TOPIC } from "./tools/bash-tool.ts";
import {
  isRuntimeUsableState,
  RUNTIME_UPDATED_TOPIC,
  type RuntimeService,
} from "./runtime-service.ts";
import {
  SESSION_COMPACTED_TOPIC,
  SESSION_EVENT_TOPIC,
  SESSION_ROLLBACK_UNDONE_TOPIC,
  SESSION_ROLLED_BACK_TOPIC,
  SESSION_SHAKEN_TOPIC,
  SESSION_UPDATED_TOPIC,
  SESSION_USER_PROMPT_TOPIC,
  type SessionCompactedEventPayload,
  type SessionRolledBackEventPayload,
  type SessionRollbackUndonePayload,
  type SessionRuntimeEventPayload,
  type SessionService,
  type SessionShakenEventPayload,
  type SessionSummary,
  type SessionUserPromptPayload,
} from "./session-service.ts";

export const STATUS_CHANGED_TOPIC = "status.changed";
export const STATUS_THROTTLE_MS = 250;
export const STATUS_CONTRIBUTOR_TIMEOUT_MS = 250;

export const BUILTIN_STATUS_ITEM_IDS = [
  "git.branch",
  "git.pr",
  "runtime.current",
  "session.model",
  "session.permission",
  "team.agents",
  "team.mode",
  "session.context",
  "session.usage",
  "session.tokens",
  "session.cache",
  "session.cost",
  "session.time",
] as const;

export const DEFAULT_STATUS_LEFT_ORDER = [
  "runtime.current",
  "git.branch",
  "git.pr",
  "session.model",
  "session.permission",
  "team.mode",
  "team.agents",
  "bash.jobs",
  "unattended.mode",
] as const;

export const DEFAULT_STATUS_CENTER_ORDER = ["session.context"] as const;

export const DEFAULT_STATUS_RIGHT_ORDER = [
  "session.tokens",
  "session.cache",
  "session.cost",
  "session.usage",
  "session.time",
] as const;

export const STATUS_PRESET_HIDDEN: Readonly<
  Record<Exclude<StatusLinePreset, "custom">, readonly string[]>
> = {
  minimal: [
    "runtime.current",
    "git.pr",
    "session.model",
    "session.permission",
    "team.mode",
    "session.tokens",
    "session.cache",
    "session.time",
  ],
  default: ["session.time"],
  full: [],
};

export interface StatusConfigurePatch {
  readonly enabled?: boolean;
  readonly preset?: StatusLinePreset;
  readonly hidden?: readonly string[];
  readonly leftOrder?: readonly string[];
  readonly centerOrder?: readonly string[];
  readonly rightOrder?: readonly string[];
  readonly usageDisplay?: StatusUsageDisplayMode;
}

export interface StatusServiceOptions {
  readonly sessions: SessionService;
  readonly git: GitService;
  readonly memory: MemoryService;
  readonly runtimes: RuntimeService;
  readonly models: ModelService;
  readonly configStore?: MiraConfigStore;
  readonly commands?: CommandRegistry;
  readonly throttleMs?: number;
  readonly contributorTimeoutMs?: number;
  readonly now?: () => number;
}

const STATUS_USAGE_KV_PREFIX = "status.usage:";

/** Token and cost totals for one session (or an aggregated group of sessions). */
export interface StatusUsageTotals {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly reasoningTokens: number;
  /** Sum of input, output, cache-read and cache-write tokens. */
  readonly totalTokens: number;
  readonly costUsd: number;
}

/** Whole-task consumption: the target session plus every descendant subagent session. */
export interface SessionTaskUsage {
  readonly sessionId: string;
  readonly root: StatusUsageTotals;
  readonly descendants: StatusUsageTotals;
  readonly total: StatusUsageTotals;
  /** Number of descendant sessions folded into `descendants` (nested dispatches included). */
  readonly descendantSessionCount: number;
  /** Per-session split: lead first, then descendants in dispatch (BFS) order. */
  readonly sessions: readonly SessionTaskUsageEntry[];
}

/** One session's share of a task's consumption. */
export interface SessionTaskUsageEntry {
  readonly sessionId: string;
  readonly parentSessionId?: string;
  readonly title?: string;
  readonly agentName?: string;
  readonly role?: string;
  readonly totals: StatusUsageTotals;
}

const ZERO_USAGE_TOTALS: StatusUsageTotals = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  reasoningTokens: 0,
  totalTokens: 0,
  costUsd: 0,
};

function sumUsageTotals(parts: readonly StatusUsageTotals[]): StatusUsageTotals {
  if (parts.length === 0) return ZERO_USAGE_TOTALS;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let reasoningTokens = 0;
  let totalTokens = 0;
  let costUsd = 0;
  for (const part of parts) {
    inputTokens += part.inputTokens;
    outputTokens += part.outputTokens;
    cacheReadTokens += part.cacheReadTokens;
    cacheWriteTokens += part.cacheWriteTokens;
    reasoningTokens += part.reasoningTokens;
    totalTokens += part.totalTokens;
    costUsd += part.costUsd;
  }
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens,
    totalTokens,
    costUsd,
  };
}

interface PersistedSessionUsageSnapshot {
  readonly contextTokens: number;
  readonly lastTokens?: TokenUsage;
  readonly totalInputTokens: number;
  readonly totalOutputTokens: number;
  readonly totalCacheReadTokens: number;
  readonly totalCacheWriteTokens: number;
  readonly totalReasoningTokens: number;
  readonly totalCost: number;
  readonly activeMs: number;
  readonly fileChars: number;
  readonly toolResultChars: number;
  readonly toolCallChars: number;
  readonly conversationChars: number;
}

interface SessionUsageTracker {
  contextTokens: number;
  lastTokens?: TokenUsage;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCacheReadTokens: number;
  totalCacheWriteTokens: number;
  totalReasoningTokens: number;
  totalCost: number;
  activeMs: number;
  turnStartedAt: number | null;
  awaitingIdleAfterTurnEnd: boolean;
  fileChars: number;
  toolResultChars: number;
  toolCallChars: number;
  conversationChars: number;
  toolNameByCallId: Map<string, string>;
}

const CHARS_PER_TOKEN = 3.5;

function estimatePayloadChars(value: unknown, depth = 0): number {
  if (typeof value === "string") {
    return value.length;
  }
  if (value === null || value === undefined) {
    return 0;
  }
  if (typeof value === "number") {
    return 8;
  }
  if (typeof value === "boolean") {
    return value ? 4 : 5;
  }
  if (depth >= 4) {
    return 32;
  }
  if (Array.isArray(value)) {
    let total = 2;
    for (let i = 0; i < value.length; i++) {
      total += estimatePayloadChars(value[i], depth + 1) + 1;
    }
    return total;
  }
  if (typeof value === "object") {
    let total = 2;
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      total += k.length + 4 + estimatePayloadChars(v, depth + 1);
    }
    return total;
  }
  return 0;
}

function isFileReadToolName(name: string): boolean {
  const lower = name.trim().toLowerCase();
  return (
    lower === "read" ||
    lower === "read_file" ||
    lower === "view_file" ||
    lower === "view_file_outline" ||
    lower === "view_code_item"
  );
}

interface ThrottleState {
  lastEmittedAt: number;
  timer: ReturnType<typeof setTimeout> | null;
  pending: boolean;
}

function formatUsd(amount: number): string {
  if (!Number.isFinite(amount) || amount <= 0) return "$0.00";
  if (amount < 0.01) return `$${amount.toFixed(4)}`;
  if (amount < 1) return `$${amount.toFixed(3)}`;
  return `$${amount.toFixed(2)}`;
}

function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 1000) return "0s";
  const totalSec = Math.floor(ms / 1000);
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hours > 0) return `${hours}h${mins}m`;
  if (mins > 0) return secs > 0 ? `${mins}m${secs}s` : `${mins}m`;
  return `${secs}s`;
}

function formatResetMinutes(totalMinutes: number): string {
  const mins = Math.max(1, Math.round(totalMinutes));
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  const rem = mins % 60;
  return rem > 0 ? `${hours}h${rem}m` : `${hours}h`;
}

function formatResetHours(totalHours: number): string {
  const hours = Math.max(1, Math.round(totalHours));
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  const rem = hours % 24;
  return rem > 0 ? `${days}d${rem}h` : `${days}d`;
}

const WINDOW_SORT_RANK: Readonly<Record<string, number>> = {
  "5h": 0,
  "1d": 1,
  "7d": 2,
  mo: 3,
};

const EXPIRY_SOON_MS = 48 * 3_600_000;
const EXPIRY_IMMINENT_MS = 24 * 3_600_000;

function formatShortCountdown(diffMs: number, isShortWindow: boolean): string {
  if (isShortWindow) {
    const mins = Math.max(1, Math.ceil(diffMs / 60_000));
    if (mins < 60) return `${mins}m`;
    return `${Math.round(mins / 60)}h`;
  }
  const hours = Math.max(1, Math.ceil(diffMs / 3_600_000));
  if (hours < 24) return `${hours}h`;
  return `${Math.round(hours / 24)}d`;
}

function compactWindowLabel(id: string): string {
  const trimmed = id.trim();
  if (trimmed.length <= 6) return trimmed;
  const firstWord = trimmed.split(/\s+/)[0] ?? trimmed;
  return firstWord.length <= 8 ? firstWord : `${firstWord.slice(0, 7)}…`;
}

/**
 * Formats a provider-agnostic `ModelUsageReport` into a compact `session.usage`
 * status line item showing used (default) or remaining quota percentages and
 * banked reset credits inline, with full plan/countdown/balance details in
 * the tooltip.
 */
export function formatUsageReportToStatusItem(
  report: ModelUsageReport,
  now: number,
  options?: { readonly usageDisplay?: StatusUsageDisplayMode },
): StatusItem | null {
  const usageDisplay: StatusUsageDisplayMode = options?.usageDisplay ?? "used";
  const allNumericWindows = (report.windows ?? []).filter(
    (w) => Boolean(w?.id) && typeof w.usedPercent === "number" && Number.isFinite(w.usedPercent),
  );
  const nonAsideWindows = allNumericWindows.filter((w) => !w.aside);
  const sourceWindows = nonAsideWindows.length > 0 ? nonAsideWindows : allNumericWindows;

  const seenWindowIds = new Set<string>();
  const validWindows: ModelUsageWindow[] = [];
  for (const w of sourceWindows) {
    if (seenWindowIds.has(w.id)) continue;
    seenWindowIds.add(w.id);
    validWindows.push(w);
  }
  validWindows.sort((a, b) => {
    const ra = WINDOW_SORT_RANK[a.id] ?? 10;
    const rb = WINDOW_SORT_RANK[b.id] ?? 10;
    return ra - rb;
  });

  const balanceDisplay = report.balance?.display?.trim() || undefined;
  const rc = report.resetCredits;
  const bankedResets =
    rc && typeof rc.availableCount === "number" && Number.isFinite(rc.availableCount)
      ? Math.max(0, Math.trunc(rc.availableCount))
      : 0;
  const limited = report.limitedAccounts;

  if (
    validWindows.length === 0 &&
    !balanceDisplay &&
    bankedResets === 0 &&
    !limited
  ) {
    return null;
  }

  const inlineParts: string[] = [];
  const tooltipParts: string[] = [];
  let tone: StatusItemTone = "default";
  const escalateTone = (next: StatusItemTone) => {
    if (next === "danger") tone = "danger";
    else if (next === "warning" && tone !== "danger") tone = "warning";
  };

  const plan = report.plan?.trim();
  const accountLabel = report.accountLabel?.trim();
  const header = [plan, accountLabel].filter(Boolean).join(" · ");
  if (header) {
    tooltipParts.push(header);
  }

  const showSingleCountdown = validWindows.length === 1 && bankedResets === 0;

  validWindows.forEach((w, idx) => {
    const used = Math.max(0, Math.min(100, w.usedPercent));
    const remaining =
      typeof w.remainingPercent === "number" && Number.isFinite(w.remainingPercent)
        ? Math.max(0, Math.min(100, w.remainingPercent))
        : Math.max(0, 100 - used);
    const remainingInt = Math.round(remaining);
    const usedInt = Math.round(used);
    const isShortWindow = w.id === "5h" || w.id === "1d";

    let countdown: string | undefined;
    let shortCountdown: string | undefined;
    if (typeof w.resetsAt === "number" && Number.isFinite(w.resetsAt) && w.resetsAt > now) {
      const diffMs = w.resetsAt - now;
      countdown = isShortWindow
        ? formatResetMinutes(Math.ceil(diffMs / 60_000))
        : formatResetHours(Math.ceil(diffMs / 3_600_000));
      shortCountdown = formatShortCountdown(diffMs, isShortWindow);
    }

    if (w.status === "exhausted" || remaining <= 5 || used >= 95) {
      escalateTone("danger");
    } else if (w.status === "warning" || remaining <= 20 || used >= 80) {
      escalateTone("warning");
    }

    // Compact inline display (up to 2 primary windows); full details in tooltip.
    const primaryInt = usageDisplay === "remaining" ? remainingInt : usedInt;
    if (idx < 2) {
      const shortId = compactWindowLabel(w.id);
      inlineParts.push(
        showSingleCountdown && shortCountdown
          ? `${shortId} ${primaryInt}% (${shortCountdown})`
          : `${shortId} ${primaryInt}%`,
      );
    }

    const detailBits = [
      usageDisplay === "remaining"
        ? `已用 ${usedInt}%`
        : `剩余 ${remainingInt}%`,
    ];
    if (countdown) detailBits.push(`${countdown}后重置`);
    if (w.display?.trim()) detailBits.push(w.display.trim());
    tooltipParts.push(
      usageDisplay === "remaining"
        ? `${w.label?.trim() || w.id}：剩余 ${remainingInt}%（${detailBits.join(" · ")}）`
        : `${w.label?.trim() || w.id}：已用 ${usedInt}%（${detailBits.join(" · ")}）`,
    );
  });

  if (validWindows.length === 0 && balanceDisplay) {
    inlineParts.push(balanceDisplay);
  }
  if (balanceDisplay) {
    tooltipParts.push(`余额：${balanceDisplay}`);
  }

  if (limited && limited.total > 0) {
    let limitedCountdown: string | undefined;
    if (
      typeof limited.resetsAt === "number" &&
      Number.isFinite(limited.resetsAt) &&
      limited.resetsAt > now
    ) {
      limitedCountdown = formatResetMinutes(
        Math.ceil((limited.resetsAt - now) / 60_000),
      );
    }
    inlineParts.push(`限${limited.count}/${limited.total}`);
    tooltipParts.push(
      `受限账号：${limited.count}/${limited.total}${limitedCountdown ? `（${limitedCountdown}后恢复）` : ""}`,
    );
    escalateTone(limited.count >= limited.total ? "danger" : "warning");
  }

  if (bankedResets > 0 && rc) {
    const redeemable =
      typeof rc.redeemableCount === "number" && Number.isFinite(rc.redeemableCount)
        ? Math.max(0, Math.trunc(rc.redeemableCount))
        : bankedResets;

    let earliestExpiryMs: number | undefined;
    let expiringSoonCount = 0;
    let hasImminentExpiry = false;
    let sawAnyExpiry = false;

    for (const credit of rc.credits ?? []) {
      if (typeof credit.expiresAt !== "number" || !Number.isFinite(credit.expiresAt)) {
        continue;
      }
      sawAnyExpiry = true;
      const delta = credit.expiresAt - now;
      if (delta <= 0) continue;
      if (earliestExpiryMs === undefined || credit.expiresAt < earliestExpiryMs) {
        earliestExpiryMs = credit.expiresAt;
      }
      const creditQty =
        typeof credit.remainingCount === "number" && credit.remainingCount > 0
          ? Math.trunc(credit.remainingCount)
          : 1;
      if (delta <= EXPIRY_SOON_MS) {
        expiringSoonCount += creditQty;
      }
      if (delta <= EXPIRY_IMMINENT_MS) {
        hasImminentExpiry = true;
      }
    }

    const allExpired = sawAnyExpiry && earliestExpiryMs === undefined;
    let resetInline = `✦${bankedResets}`;
    let expLabel: string | undefined;
    if (earliestExpiryMs !== undefined) {
      expLabel = formatResetHours(Math.ceil((earliestExpiryMs - now) / 3_600_000));
      if (expiringSoonCount > 0) {
        resetInline += `▲${expiringSoonCount}`;
      }
    } else if (allExpired) {
      resetInline += "!";
    }
    inlineParts.push(resetInline);

    if (hasImminentExpiry) {
      escalateTone("danger");
    } else if (expiringSoonCount > 0 || (redeemable === 0 && bankedResets > 0)) {
      escalateTone("warning");
    }

    const resetTooltipBits: string[] = [
      redeemable !== bankedResets
        ? `重置次数：${bankedResets} 次（可用 ${redeemable} 次）`
        : `重置次数：${bankedResets} 次`,
    ];
    if (expLabel) {
      resetTooltipBits.push(`最早 ${expLabel} 后到期`);
    } else if (allExpired) {
      resetTooltipBits.push("已过期");
    }
    if (redeemable === 0 && rc.unavailableReason?.trim()) {
      resetTooltipBits.push(rc.unavailableReason.trim());
    }
    tooltipParts.push(resetTooltipBits.join(" · "));
  }

  for (const note of report.notes ?? []) {
    const trimmed = note.trim();
    if (trimmed) tooltipParts.push(trimmed);
  }

  if (inlineParts.length === 0) return null;

  return {
    id: "session.usage",
    group: "right",
    priority: 72,
    icon: "battery",
    tone,
    text: inlineParts.join(" "),
    tooltip: tooltipParts.join(" · "),
  };
}

function _abbreviatePath(fullPath: string, maxLen = 24): string {
  if (!fullPath) return "";
  const home = os.homedir();
  let display = fullPath;
  if (home && (display === home || display.startsWith(`${home}/`))) {
    display = `~${display.slice(home.length)}`;
  }
  if (display.length <= maxLen) return display;
  const parts = display.split("/").filter(Boolean);
  if (parts.length <= 1) {
    return `…${display.slice(-(maxLen - 1))}`;
  }
  const tail = parts[parts.length - 1]!;
  const parent = parts[parts.length - 2]!;
  const twoSeg = `…/${parent}/${tail}`;
  if (twoSeg.length <= maxLen) return twoSeg;
  if (tail.length <= maxLen - 2) return `…/${tail}`;
  return `…${tail.slice(-(maxLen - 1))}`;
}

function isValidStatusItem(raw: unknown): raw is StatusItem {
  if (typeof raw !== "object" || raw === null) return false;
  const rec = raw as Record<string, unknown>;
  if (typeof rec.id !== "string" || rec.id.trim().length === 0) return false;
  if (
    rec.group !== "left" &&
    rec.group !== "center" &&
    rec.group !== "right"
  ) {
    return false;
  }
  if (typeof rec.priority !== "number" || !Number.isFinite(rec.priority)) {
    return false;
  }
  if (typeof rec.text !== "string") return false;
  if (
    rec.tone !== undefined &&
    rec.tone !== "default" &&
    rec.tone !== "warning" &&
    rec.tone !== "danger"
  ) {
    return false;
  }
  if (
    rec.progress !== undefined &&
    (typeof rec.progress !== "number" || !Number.isFinite(rec.progress))
  ) {
    return false;
  }
  return true;
}

function isContributorObject(raw: unknown): raw is StatusItemContributor {
  return (
    typeof raw === "object" &&
    raw !== null &&
    typeof (raw as { id?: unknown }).id === "string" &&
    typeof (raw as { provide?: unknown }).provide === "function"
  );
}

export class StatusService {
  private readonly kernel: Kernel;
  private readonly sessions: SessionService;
  private readonly git: GitService;
  private readonly memory: MemoryService;
  private readonly runtimes: RuntimeService;
  private readonly models: ModelService;
  private readonly explicitConfigStore?: MiraConfigStore;
  private commands?: CommandRegistry;
  private readonly throttleMs: number;
  private readonly contributorTimeoutMs: number;
  private readonly now: () => number;

  private readonly usageBySession = new Map<string, SessionUsageTracker>();
  private readonly hydratedSessions = new Set<string>();
  private readonly throttleBySession = new Map<string, ThrottleState>();
  private readonly contributorFailures = new Map<string, number>();
  private setBoundedCache<K, V>(map: Map<K, V>, key: K, value: V, max = 128): void {
    if (map.has(key)) {
      map.delete(key);
    } else if (map.size >= max) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
    map.set(key, value);
  }

  private readonly gitCache = new Map<string, { at: number; item: StatusItem | null }>();
  private readonly lastGitScopeBySession = new Map<string, string>();
  private readonly lastServedScopeBySession = new Map<string, string>();
  private readonly runtimeCache = new Map<string, { at: number; item: StatusItem }>();
  private readonly contextWindowCache = new Map<string, { at: number; value: number | undefined }>();
  private readonly unsubs: Unsubscribe[] = [];
  private activeTickTimer: ReturnType<typeof setInterval> | null = null;
  private disposed = false;
  private readonly watchedSessions = new Set<string>();
  private readonly inflightGit = new Map<string, Promise<StatusItem | null>>();
  private readonly inflightPr = new Map<string, Promise<StatusItem | null>>();

  constructor(kernel: Kernel, options: StatusServiceOptions) {
    this.kernel = kernel;
    this.sessions = options.sessions;
    this.git = options.git;
    this.memory = options.memory;
    this.runtimes = options.runtimes;
    this.models = options.models;
    this.explicitConfigStore = options.configStore;
    this.commands = options.commands;
    this.throttleMs = options.throttleMs ?? STATUS_THROTTLE_MS;
    this.contributorTimeoutMs =
      options.contributorTimeoutMs ?? STATUS_CONTRIBUTOR_TIMEOUT_MS;
    this.now = options.now ?? (() => Date.now());

    if (!kernel.services.has("status")) {
      kernel.services.register("status", this, "core");
    }

    this.bindEvents();
  }

  /** Attach command registry after construction (used by CoreRpcRouter). */
  setCommandRegistry(registry: CommandRegistry): void {
    this.commands = registry;
  }

  private getConfigStore(): MiraConfigStore | undefined {
    return (
      this.explicitConfigStore ??
      this.kernel.services.tryGet<MiraConfigStore>("mira.config.store")
    );
  }

  getConfig(): StatusLineConfig {
    const stored = this.getConfigStore()?.read().statusLine;
    const preset: StatusLinePreset = stored?.preset ?? "default";
    const hidden =
      preset === "custom"
        ? stored?.hidden
          ? [...stored.hidden]
          : []
        : [...STATUS_PRESET_HIDDEN[preset]];

    return {
      enabled: stored?.enabled ?? true,
      preset,
      hidden,
      leftOrder:
        stored?.leftOrder && stored.leftOrder.length > 0
          ? [...stored.leftOrder]
          : [...DEFAULT_STATUS_LEFT_ORDER],
      centerOrder:
        stored?.centerOrder && stored.centerOrder.length > 0
          ? [...stored.centerOrder]
          : [...DEFAULT_STATUS_CENTER_ORDER],
      rightOrder:
        stored?.rightOrder && stored.rightOrder.length > 0
          ? [...stored.rightOrder]
          : [...DEFAULT_STATUS_RIGHT_ORDER],
      usageDisplay: stored?.usageDisplay ?? "used",
    };
  }

  configure(patch: StatusConfigurePatch): StatusLineConfig {
    const store = this.getConfigStore();
    if (!store) {
      throw new AppError(
        "INVALID_CONFIG_VALUE",
        -32004,
        "Configuration store is not available",
      );
    }

    const dedupeList = (list: readonly string[]) =>
      Array.from(new Set(list.map((id) => id.trim()).filter((id) => id.length > 0)));

    let nextConfig: StatusLineConfig = this.getConfig();
    store.update((cur) => {
      const prev = cur.statusLine;
      const enabled =
        patch.enabled !== undefined ? patch.enabled : (prev?.enabled ?? true);
      const usageDisplay: StatusUsageDisplayMode =
        patch.usageDisplay !== undefined
          ? patch.usageDisplay
          : (prev?.usageDisplay ?? "used");

      const hasLayoutPatch =
        patch.hidden !== undefined ||
        patch.leftOrder !== undefined ||
        patch.centerOrder !== undefined ||
        patch.rightOrder !== undefined;

      // Selecting a built-in preset without explicit layout overrides resets layout to that preset.
      if (
        patch.preset &&
        patch.preset !== "custom" &&
        !hasLayoutPatch
      ) {
        const preset = patch.preset;
        nextConfig = {
          enabled,
          preset,
          hidden: [...STATUS_PRESET_HIDDEN[preset]],
          leftOrder: [...DEFAULT_STATUS_LEFT_ORDER],
          centerOrder: [...DEFAULT_STATUS_CENTER_ORDER],
          rightOrder: [...DEFAULT_STATUS_RIGHT_ORDER],
          usageDisplay,
        };
        return {
          ...cur,
          statusLine:
            enabled === true && preset === "default" && usageDisplay === "used"
              ? undefined
              : {
                  enabled,
                  preset,
                  ...(usageDisplay !== "used" ? { usageDisplay } : {}),
                },
        };
      }

      const prevEffective = this.getConfig();
      const preset: StatusLinePreset =
        patch.preset ?? (hasLayoutPatch ? "custom" : prevEffective.preset);
      const hidden =
        patch.hidden !== undefined
          ? dedupeList(patch.hidden)
          : [...prevEffective.hidden];
      const leftOrder =
        patch.leftOrder !== undefined
          ? dedupeList(patch.leftOrder)
          : [...(prevEffective.leftOrder ?? DEFAULT_STATUS_LEFT_ORDER)];
      const centerOrder =
        patch.centerOrder !== undefined
          ? dedupeList(patch.centerOrder)
          : [...(prevEffective.centerOrder ?? DEFAULT_STATUS_CENTER_ORDER)];
      const rightOrder =
        patch.rightOrder !== undefined
          ? dedupeList(patch.rightOrder)
          : [...(prevEffective.rightOrder ?? DEFAULT_STATUS_RIGHT_ORDER)];

      nextConfig = {
        enabled,
        preset,
        hidden,
        leftOrder,
        centerOrder,
        rightOrder,
        usageDisplay,
      };

      const isDefaultState =
        enabled === true &&
        preset === "default" &&
        usageDisplay === "used" &&
        hidden.length === STATUS_PRESET_HIDDEN.default.length &&
        STATUS_PRESET_HIDDEN.default.every((id) => hidden.includes(id));

      return {
        ...cur,
        statusLine: isDefaultState
          ? undefined
          : {
              enabled,
              preset,
              ...(usageDisplay !== "used" ? { usageDisplay } : {}),
              ...(preset === "custom"
                ? { hidden, leftOrder, centerOrder, rightOrder }
                : {}),
            },
      };
    });

    this.kernel.events.emit("config.updated", {
      key: "statusLine",
      value: nextConfig,
    });
    this.scheduleAllActiveSessions();
    return nextConfig;
  }

  /**
   * Folds a tracked session's usage into plain totals (zeros when never tracked).
   */
  private collectUsageTotals(sessionId: string): StatusUsageTotals {
    const tracker = this.usageBySession.get(sessionId);
    if (!tracker) return ZERO_USAGE_TOTALS;
    const inputTokens = tracker.totalInputTokens;
    const outputTokens = tracker.totalOutputTokens;
    const cacheReadTokens = tracker.totalCacheReadTokens;
    const cacheWriteTokens = tracker.totalCacheWriteTokens;
    return {
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      reasoningTokens: tracker.totalReasoningTokens,
      totalTokens: inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens,
      costUsd: tracker.totalCost,
    };
  }

  /**
   * Aggregate token & cost totals for one task: the target session plus every
   * descendant subagent session (nested dispatches included, archived ones too).
   * Uses the same persisted per-session usage snapshots as the status line, so
   * the numbers never double-count agent records.
   */
  async getTaskUsage(sessionId: string): Promise<SessionTaskUsage> {
    const trimmed = sessionId.trim();
    const target = trimmed.length > 0 ? this.sessions.getSession(trimmed) : undefined;
    if (!target) {
      throw new AppError(
        "SESSION_NOT_FOUND",
        -32001,
        `Session "${sessionId}" not found`,
        { sessionId },
      );
    }

    const childIdsByParent = new Map<string, string[]>();
    const summaryById = new Map<string, SessionSummary>();
    for (const summary of this.sessions.listSessions({ includeArchived: true })) {
      summaryById.set(summary.id, summary);
      const parentId = summary.parentSessionId;
      if (!parentId) continue;
      const bucket = childIdsByParent.get(parentId);
      if (bucket) bucket.push(summary.id);
      else childIdsByParent.set(parentId, [summary.id]);
    }

    const descendantIds: string[] = [];
    const visited = new Set<string>([target.id]);
    const queue: string[] = [target.id];
    while (queue.length > 0) {
      const currentId = queue.shift()!;
      for (const childId of childIdsByParent.get(currentId) ?? []) {
        if (visited.has(childId)) continue;
        visited.add(childId);
        descendantIds.push(childId);
        queue.push(childId);
      }
    }

    await this.ensureSessionHydrated(target.id);
    await Promise.all(
      descendantIds.map((id) => this.ensureSessionHydrated(id)),
    );

    const root = this.collectUsageTotals(target.id);
    const descendantTotals = descendantIds.map((id) =>
      this.collectUsageTotals(id),
    );
    const descendants = sumUsageTotals(descendantTotals);
    const total = sumUsageTotals([root, descendants]);

    const text = (value: unknown): string | undefined =>
      typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
    const entry = (id: string, totals: StatusUsageTotals): SessionTaskUsageEntry => {
      const summary = summaryById.get(id);
      const title = text(summary?.title);
      const agentName = text(summary?.metadata?.agentName);
      const role = text(summary?.metadata?.role);
      return {
        sessionId: id,
        ...(summary?.parentSessionId ? { parentSessionId: summary.parentSessionId } : {}),
        ...(title ? { title } : {}),
        ...(agentName ? { agentName } : {}),
        ...(role ? { role } : {}),
        totals,
      };
    };

    return {
      sessionId: target.id,
      root,
      descendants,
      total,
      descendantSessionCount: descendantIds.length,
      sessions: [
        entry(target.id, root),
        ...descendantIds.map((id, idx) => entry(id, descendantTotals[idx]!)),
      ],
    };
  }

  getContributorFailureCount(contributorKey: string): number {
    return this.contributorFailures.get(contributorKey) ?? 0;
  }

  private recordFailure(contributorKey: string): void {
    this.contributorFailures.set(
      contributorKey,
      (this.contributorFailures.get(contributorKey) ?? 0) + 1,
    );
  }

  private getOrCreateTracker(sessionId: string): SessionUsageTracker {
    let tracker = this.usageBySession.get(sessionId);
    if (!tracker) {
      tracker = {
        contextTokens: 0,
        totalInputTokens: 0,
        totalOutputTokens: 0,
        totalCacheReadTokens: 0,
        totalCacheWriteTokens: 0,
        totalReasoningTokens: 0,
        totalCost: 0,
        activeMs: 0,
        turnStartedAt: null,
        awaitingIdleAfterTurnEnd: false,
        fileChars: 0,
        toolResultChars: 0,
        toolCallChars: 0,
        conversationChars: 0,
        toolNameByCallId: new Map(),
      };
      this.usageBySession.set(sessionId, tracker);
    }
    return tracker;
  }

  private cleanupSession(sessionId: string): void {
    this.usageBySession.delete(sessionId);
    this.hydratedSessions.delete(sessionId);
    const throttle = this.throttleBySession.get(sessionId);
    if (throttle?.timer) {
      clearTimeout(throttle.timer);
    }
    this.throttleBySession.delete(sessionId);
    this.watchedSessions.delete(sessionId);
    this.lastGitScopeBySession.delete(sessionId);
    this.lastServedScopeBySession.delete(sessionId);
    this.syncActiveTicker();
  }

  private syncActiveTicker(): void {
    // Elapsed seconds are driven locally on the client; no backend 1s full-snapshot ticker needed.
    if (this.activeTickTimer !== null) {
      clearInterval(this.activeTickTimer);
      this.activeTickTimer = null;
    }
  }

  private async ensureSessionHydrated(sessionId: string): Promise<void> {
    if (this.hydratedSessions.has(sessionId)) {
      return;
    }
    this.hydratedSessions.add(sessionId);

    const existing = this.usageBySession.get(sessionId);
    if (
      existing &&
      (existing.contextTokens > 0 ||
        existing.totalInputTokens > 0 ||
        existing.activeMs > 0)
    ) {
      return;
    }

    const store = this.kernel.services.tryGet<Store>("store");
    if (!store) {
      return;
    }

    try {
      const persisted = await store.kv.get<PersistedSessionUsageSnapshot>(
        `${STATUS_USAGE_KV_PREFIX}${sessionId}`,
      );
      if (persisted && typeof persisted.contextTokens === "number") {
        const tracker = this.getOrCreateTracker(sessionId);
        tracker.contextTokens = persisted.contextTokens;
        tracker.lastTokens = persisted.lastTokens;
        tracker.totalInputTokens = persisted.totalInputTokens ?? 0;
        tracker.totalOutputTokens = persisted.totalOutputTokens ?? 0;
        tracker.totalCacheReadTokens = persisted.totalCacheReadTokens ?? 0;
        tracker.totalCacheWriteTokens = persisted.totalCacheWriteTokens ?? 0;
        tracker.totalReasoningTokens = persisted.totalReasoningTokens ?? 0;
        tracker.totalCost = persisted.totalCost ?? 0;
        tracker.activeMs = persisted.activeMs ?? 0;
        tracker.fileChars = persisted.fileChars ?? 0;
        tracker.toolResultChars = persisted.toolResultChars ?? 0;
        tracker.toolCallChars = persisted.toolCallChars ?? 0;
        tracker.conversationChars = persisted.conversationChars ?? 0;
        return;
      }

      const events = await store.events.read({ streamId: sessionId });
      if (events.length === 0) {
        return;
      }
      const tracker = this.getOrCreateTracker(sessionId);
      let openTurnStart: number | null = null;
      for (const row of events) {
        const rowTs =
          typeof row.timestamp === "number" && Number.isFinite(row.timestamp)
            ? row.timestamp
            : null;
        if (row.type === SESSION_USER_PROMPT_TOPIC) {
          if (openTurnStart === null && rowTs !== null) {
            openTurnStart = rowTs;
          }
          const payload = row.payload as SessionUserPromptPayload | undefined;
          if (payload && typeof payload.text === "string") {
            tracker.conversationChars += payload.text.length;
          }
          if (payload && Array.isArray(payload.attachments)) {
            for (const att of payload.attachments) {
              if (att.type === "file" || att.type === "text") {
                tracker.fileChars +=
                  typeof att.content === "string"
                    ? att.content.length
                    : typeof att.size === "number" && att.size > 0
                      ? Math.min(att.size, 64_000)
                      : 800;
              }
            }
          }
        } else if (row.type === SESSION_EVENT_TOPIC) {
          const payload = row.payload as SessionRuntimeEventPayload | undefined;
          const ev = payload?.event;
          if (!ev) continue;
          if (ev.type === "turn.end") {
            if (openTurnStart !== null && rowTs !== null && rowTs >= openTurnStart) {
              tracker.activeMs += rowTs - openTurnStart;
            }
            openTurnStart = null;
            continue;
          }
          if (openTurnStart === null && rowTs !== null) {
            openTurnStart = rowTs;
          }
          if (ev.type === "text.delta" || ev.type === "thinking.delta") {
            tracker.conversationChars += ev.text.length;
          } else if (ev.type === "tool.start") {
            tracker.toolNameByCallId.set(ev.id, ev.name);
            tracker.toolCallChars +=
              ev.name.length + estimatePayloadChars(ev.input);
          } else if (ev.type === "tool.end") {
            const toolName = tracker.toolNameByCallId.get(ev.id) ?? "";
            tracker.toolNameByCallId.delete(ev.id);
            const chars =
              estimatePayloadChars(ev.output) +
              (typeof ev.error === "string" ? ev.error.length : 0);
            if (isFileReadToolName(toolName)) {
              tracker.fileChars += chars;
            } else {
              tracker.toolResultChars += chars;
            }
          } else if (ev.type === "usage") {
            const t = ev.tokens;
            const inp = t.inputTokens ?? 0;
            const out = t.outputTokens ?? 0;
            const cacheRead = t.cacheReadTokens ?? 0;
            const cacheWrite = t.cacheWriteTokens ?? 0;
            const reasoning = t.reasoningTokens ?? 0;
            tracker.contextTokens = resolveContextTokens(t, {
              includeOutput: true,
            });
            tracker.lastTokens = t;
            tracker.totalInputTokens += inp;
            tracker.totalOutputTokens += out;
            tracker.totalCacheReadTokens += cacheRead;
            tracker.totalCacheWriteTokens += cacheWrite;
            tracker.totalReasoningTokens += reasoning;
            if (typeof ev.cost === "number" && Number.isFinite(ev.cost)) {
              tracker.totalCost += ev.cost;
            }
          }
        }
      }
      if (
        openTurnStart !== null &&
        tracker.turnStartedAt === null &&
        this.sessions.getSession(sessionId)?.status === "running"
      ) {
        tracker.turnStartedAt = openTurnStart;
      }
      this.persistUsageSnapshot(sessionId, tracker);
    } catch {
      // Fail open if event log read fails.
    }
  }

  private persistUsageSnapshot(
    sessionId: string,
    tracker: SessionUsageTracker,
  ): void {
    const store = this.kernel.services.tryGet<Store>("store");
    if (!store) return;
    const snap: PersistedSessionUsageSnapshot = {
      contextTokens: tracker.contextTokens,
      ...(tracker.lastTokens ? { lastTokens: tracker.lastTokens } : {}),
      totalInputTokens: tracker.totalInputTokens,
      totalOutputTokens: tracker.totalOutputTokens,
      totalCacheReadTokens: tracker.totalCacheReadTokens,
      totalCacheWriteTokens: tracker.totalCacheWriteTokens,
      totalReasoningTokens: tracker.totalReasoningTokens,
      totalCost: tracker.totalCost,
      activeMs: tracker.activeMs,
      fileChars: tracker.fileChars,
      toolResultChars: tracker.toolResultChars,
      toolCallChars: tracker.toolCallChars,
      conversationChars: tracker.conversationChars,
    };
    void store.kv
      .set(`${STATUS_USAGE_KV_PREFIX}${sessionId}`, snap)
      .catch(() => {});
  }

  private deleteUsageSnapshot(sessionId: string): void {
    const store = this.kernel.services.tryGet<Store>("store");
    if (!store) return;
    void store.kv.delete(`${STATUS_USAGE_KV_PREFIX}${sessionId}`).catch(() => {});
  }

  private bindEvents(): void {
    this.unsubs.push(
      this.kernel.events.on(SESSION_USER_PROMPT_TOPIC, (raw) => {
        const payload = raw as SessionUserPromptPayload | undefined;
        if (!payload || typeof payload.sessionId !== "string") {
          return;
        }
        const tracker = this.getOrCreateTracker(payload.sessionId);
        tracker.awaitingIdleAfterTurnEnd = false;
        if (
          tracker.turnStartedAt === null &&
          this.sessions.getSession(payload.sessionId)?.status === "running"
        ) {
          tracker.turnStartedAt = this.now();
          this.scheduleEmit(payload.sessionId);
        }
        if (typeof payload.text === "string") {
          tracker.conversationChars += payload.text.length;
        }
        if (Array.isArray(payload.attachments)) {
          for (const att of payload.attachments) {
            if (att.type === "file" || att.type === "text") {
              tracker.fileChars +=
                typeof att.content === "string"
                  ? att.content.length
                  : typeof att.size === "number" && att.size > 0
                    ? Math.min(att.size, 64_000)
                    : 800;
            }
          }
        }
      }),
    );

    this.unsubs.push(
      this.kernel.events.on(SESSION_EVENT_TOPIC, (raw) => {
        const payload = raw as SessionRuntimeEventPayload | undefined;
        if (!payload || typeof payload.sessionId !== "string" || !payload.event) {
          return;
        }
        const { sessionId, event } = payload;
        if (event.type === "text.delta" || event.type === "thinking.delta") {
          const tracker = this.getOrCreateTracker(sessionId);
          tracker.awaitingIdleAfterTurnEnd = false;
          if (
            tracker.turnStartedAt === null &&
            this.sessions.getSession(sessionId)?.status === "running"
          ) {
            tracker.turnStartedAt = this.now();
            this.scheduleEmit(sessionId);
          }
          tracker.conversationChars += event.text.length;
        } else if (event.type === "tool.start") {
          const tracker = this.getOrCreateTracker(sessionId);
          tracker.awaitingIdleAfterTurnEnd = false;
          if (
            tracker.turnStartedAt === null &&
            this.sessions.getSession(sessionId)?.status === "running"
          ) {
            tracker.turnStartedAt = this.now();
            this.scheduleEmit(sessionId);
          }
          tracker.toolNameByCallId.set(event.id, event.name);
          tracker.toolCallChars +=
            event.name.length + estimatePayloadChars(event.input);
        } else if (event.type === "tool.end") {
          const tracker = this.getOrCreateTracker(sessionId);
          const toolName = tracker.toolNameByCallId.get(event.id) ?? "";
          tracker.toolNameByCallId.delete(event.id);
          const chars =
            estimatePayloadChars(event.output) +
            (typeof event.error === "string" ? event.error.length : 0);
          if (isFileReadToolName(toolName)) {
            tracker.fileChars += chars;
          } else {
            tracker.toolResultChars += chars;
          }
          this.scheduleEmit(sessionId);
        } else if (event.type === "usage") {
          const tracker = this.getOrCreateTracker(sessionId);
          const t = event.tokens;
          const inp = t.inputTokens ?? 0;
          const out = t.outputTokens ?? 0;
          const cacheRead = t.cacheReadTokens ?? 0;
          const cacheWrite = t.cacheWriteTokens ?? 0;
          const reasoning = t.reasoningTokens ?? 0;
          const totalContext = resolveContextTokens(t, {
            includeOutput: true,
          });
          tracker.contextTokens = totalContext;
          tracker.lastTokens = t;
          tracker.totalInputTokens += inp;
          tracker.totalOutputTokens += out;
          tracker.totalCacheReadTokens += cacheRead;
          tracker.totalCacheWriteTokens += cacheWrite;
          tracker.totalReasoningTokens += reasoning;
          if (typeof event.cost === "number" && Number.isFinite(event.cost)) {
            tracker.totalCost += event.cost;
          }
          this.scheduleEmit(sessionId);
        } else if (event.type === "turn.end") {
          const tracker = this.getOrCreateTracker(sessionId);
          if (tracker.turnStartedAt !== null) {
            tracker.activeMs += Math.max(0, this.now() - tracker.turnStartedAt);
            tracker.turnStartedAt = null;
            tracker.awaitingIdleAfterTurnEnd = true;
          }
          const sess = this.sessions.getSession(sessionId);
          if (sess?.model?.provider) {
            this.models.invalidateUsageCache(sess.model.provider);
          }
          if (sess?.cwd) {
            this.invalidateGitCacheForCwd(sess.cwd);
          }
          this.persistUsageSnapshot(sessionId, tracker);
          this.syncActiveTicker();
          this.scheduleEmit(sessionId);
        } else if (event.type === "model.resolved") {
          const sess = this.sessions.getSession(sessionId);
          if (sess?.model?.provider) {
            this.models.invalidateUsageCache(sess.model.provider);
          }
          this.scheduleEmit(sessionId);
        } else if (event.type === "file.changed") {
          const sess = this.sessions.getSession(sessionId);
          if (sess?.cwd) {
            this.scheduleGitCacheInvalidateForCwd(sess.cwd, sessionId);
          }
          this.scheduleEmit(sessionId);
        }
      }),
    );

    this.unsubs.push(
      this.kernel.events.on(SESSION_COMPACTED_TOPIC, (raw) => {
        const payload = raw as SessionCompactedEventPayload | undefined;
        if (!payload || typeof payload.sessionId !== "string") {
          return;
        }
        const tracker = this.getOrCreateTracker(payload.sessionId);
        tracker.contextTokens =
          typeof payload.tokensAfter === "number" &&
          Number.isFinite(payload.tokensAfter) &&
          payload.tokensAfter >= 0
            ? payload.tokensAfter
            : 0;
        tracker.lastTokens = undefined;
        tracker.fileChars = 0;
        tracker.toolResultChars = 0;
        tracker.toolCallChars = 0;
        tracker.conversationChars =
          typeof payload.summary === "string" ? payload.summary.length : 0;
        tracker.toolNameByCallId.clear();
        this.persistUsageSnapshot(payload.sessionId, tracker);
        this.scheduleEmit(payload.sessionId);
      }),
    );

    this.unsubs.push(
      this.kernel.events.on(SESSION_SHAKEN_TOPIC, (raw) => {
        const payload = raw as SessionShakenEventPayload | undefined;
        if (!payload || typeof payload.sessionId !== "string") {
          return;
        }
        const tracker = this.getOrCreateTracker(payload.sessionId);
        if (
          typeof payload.tokensAfter === "number" &&
          Number.isFinite(payload.tokensAfter) &&
          payload.tokensAfter >= 0
        ) {
          tracker.contextTokens = payload.tokensAfter;
        } else if (
          typeof payload.freedTokens === "number" &&
          Number.isFinite(payload.freedTokens) &&
          payload.freedTokens > 0
        ) {
          tracker.contextTokens = Math.max(
            0,
            tracker.contextTokens - payload.freedTokens,
          );
        }
        if (
          typeof payload.freedChars === "number" &&
          Number.isFinite(payload.freedChars) &&
          payload.freedChars > 0
        ) {
          tracker.toolResultChars = Math.max(
            0,
            tracker.toolResultChars - payload.freedChars,
          );
        }
        this.persistUsageSnapshot(payload.sessionId, tracker);
        this.scheduleEmit(payload.sessionId);
      }),
    );

    this.unsubs.push(
      this.kernel.events.on(SESSION_ROLLED_BACK_TOPIC, (raw) => {
        const payload = raw as SessionRolledBackEventPayload | undefined;
        if (!payload || typeof payload.sessionId !== "string") {
          return;
        }
        this.deleteUsageSnapshot(payload.sessionId);
        this.hydratedSessions.delete(payload.sessionId);
        if (payload.turnIndex === 0) {
          const tracker = this.getOrCreateTracker(payload.sessionId);
          tracker.contextTokens = 0;
          tracker.lastTokens = undefined;
          tracker.activeMs = 0;
          tracker.turnStartedAt = null;
          tracker.awaitingIdleAfterTurnEnd = false;
          tracker.fileChars = 0;
          tracker.toolResultChars = 0;
          tracker.toolCallChars = 0;
          tracker.conversationChars = 0;
          tracker.toolNameByCallId.clear();
        }
        this.scheduleEmit(payload.sessionId);
      }),
    );

    this.unsubs.push(
      this.kernel.events.on(SESSION_ROLLBACK_UNDONE_TOPIC, (raw) => {
        const payload = raw as SessionRollbackUndonePayload | undefined;
        if (!payload || typeof payload.sessionId !== "string") {
          return;
        }
        const { sessionId } = payload;
        // Undo re-appends the dropped events, so rebuild usage from the restored log
        // (the persisted snapshot must be gone first or hydration would reload it).
        this.usageBySession.delete(sessionId);
        this.hydratedSessions.delete(sessionId);
        const store = this.kernel.services.tryGet<Store>("store");
        void (store?.kv.delete(`${STATUS_USAGE_KV_PREFIX}${sessionId}`) ?? Promise.resolve())
          .catch(() => {})
          .then(() => this.ensureSessionHydrated(sessionId))
          .then(() => this.scheduleEmit(sessionId));
      }),
    );

    this.unsubs.push(
      this.kernel.events.on(SESSION_UPDATED_TOPIC, (raw) => {
        const summary = raw as SessionSummary | undefined;
        if (!summary || typeof summary.id !== "string") {
          return;
        }
        if (summary.status === "disposed") {
          this.deleteUsageSnapshot(summary.id);
          this.cleanupSession(summary.id);
          return;
        }
        const tracker = this.getOrCreateTracker(summary.id);
        if (summary.status === "running") {
          if (tracker.turnStartedAt === null && !tracker.awaitingIdleAfterTurnEnd) {
            tracker.turnStartedAt = this.now();
          }
        } else {
          tracker.awaitingIdleAfterTurnEnd = false;
          if (tracker.turnStartedAt !== null) {
            tracker.activeMs += Math.max(0, this.now() - tracker.turnStartedAt);
            tracker.turnStartedAt = null;
          }
        }
        this.syncActiveTicker();
        // Only invalidate cached git status when the session's cwd or worktree
        // binding actually changes (not on every tool.start / tool.end activity tick).
        const nextGitScope = `${summary.cwd}|${summary.worktree?.enabled ? "1" : "0"}|${summary.worktree?.path ?? ""}|${summary.worktree?.branch ?? ""}`;
        const prevGitScope = this.lastGitScopeBySession.get(summary.id);
        this.lastGitScopeBySession.set(summary.id, nextGitScope);
        if (prevGitScope !== undefined && prevGitScope !== nextGitScope) {
          this.invalidateGitCacheForCwd(summary.cwd);
          const prevCwd = prevGitScope.split("|")[0];
          if (prevCwd && prevCwd !== summary.cwd) {
            this.invalidateGitCacheForCwd(prevCwd);
          }
        }
        const nextServedScope = `${summary.model?.provider ?? ""}|${summary.model?.id ?? ""}|${summary.servedModel?.id ?? ""}|${summary.servedModel?.via ?? ""}`;
        const prevServedScope = this.lastServedScopeBySession.get(summary.id);
        this.lastServedScopeBySession.set(summary.id, nextServedScope);
        if (prevServedScope !== undefined && prevServedScope !== nextServedScope) {
          if (summary.model?.provider) {
            this.models.invalidateUsageCache(summary.model.provider);
          }
          const prevProvider = prevServedScope.split("|")[0];
          if (prevProvider && prevProvider !== summary.model?.provider) {
            this.models.invalidateUsageCache(prevProvider);
          }
        }
        this.scheduleEmit(summary.id);
      }),
    );

    this.unsubs.push(
      this.kernel.events.on("git.updated", (raw) => {
        const payload = raw as { cwd?: string } | undefined;
        if (payload?.cwd) {
          for (const key of this.gitCache.keys()) {
            if (key.startsWith(`${payload.cwd}|`)) {
              this.gitCache.delete(key);
            }
          }
        } else {
          this.gitCache.clear();
        }
        this.scheduleAllActiveSessions();
      }),
    );

    this.unsubs.push(
      this.kernel.events.on("team.mode.updated", (raw) => {
        const payload = raw as { sessionId?: string } | undefined;
        if (payload?.sessionId) {
          this.scheduleEmit(payload.sessionId);
        } else {
          this.scheduleAllActiveSessions();
        }
      }),
    );

    this.unsubs.push(
      this.kernel.events.on(MEMORY_UPDATED_TOPIC, () => {
        this.scheduleAllActiveSessions();
      }),
    );

    this.unsubs.push(
      this.kernel.events.on(RUNTIME_UPDATED_TOPIC, () => {
        this.scheduleAllActiveSessions();
      }),
    );

    this.unsubs.push(
      this.kernel.events.on(MODEL_UPDATED_TOPIC, () => {
        this.scheduleAllActiveSessions();
      }),
    );

    this.unsubs.push(
      this.kernel.events.on(POWER_CHANGED_TOPIC, () => {
        this.scheduleAllActiveSessions();
      }),
    );

    this.unsubs.push(
      this.kernel.events.on(BASH_JOBS_CHANGED_TOPIC, () => {
        this.scheduleAllActiveSessions();
      }),
    );

    this.unsubs.push(
      this.kernel.events.on("unattended.changed", () => {
        this.scheduleAllActiveSessions();
      }),
    );

    this.unsubs.push(
      this.kernel.events.on("unattended.ledger.updated", () => {
        this.scheduleAllActiveSessions();
      }),
    );

    this.unsubs.push(
      this.kernel.events.on("agent.updated", (raw) => {
        const payload = raw as { readonly parentSessionId?: string } | undefined;
        if (payload?.parentSessionId) {
          this.scheduleEmit(payload.parentSessionId);
        } else {
          this.scheduleAllActiveSessions();
        }
      }),
    );

    this.unsubs.push(
      this.kernel.events.on("config.updated", (raw) => {
        const payload = raw as { key?: string } | undefined;
        if (
          payload?.key === "statusLine" ||
          payload?.key === "runtime" ||
          payload?.key === "memory"
        ) {
          this.scheduleAllActiveSessions();
        }
      }),
    );

    this.unsubs.push(
      this.kernel.contributions.onChange((point) => {
        if (point === STATUS_CONTRIBUTION_POINT) {
          this.scheduleAllActiveSessions();
        }
      }),
    );
  }

  private readonly gitInvalidateTimers = new Map<
    string,
    { timer: ReturnType<typeof setTimeout>; sessionIds: Set<string> }
  >();

  private scheduleGitCacheInvalidateForCwd(
    cwd: string,
    sessionId: string,
  ): void {
    const existing = this.gitInvalidateTimers.get(cwd);
    if (existing) {
      existing.sessionIds.add(sessionId);
      return;
    }
    const sessionIds = new Set<string>([sessionId]);
    const timer = setTimeout(() => {
      this.gitInvalidateTimers.delete(cwd);
      if (this.disposed) return;
      this.invalidateGitCacheForCwd(cwd);
      for (const sid of sessionIds) {
        this.scheduleEmit(sid);
      }
    }, 1_000);
    if (typeof timer.unref === "function") timer.unref();
    this.gitInvalidateTimers.set(cwd, { timer, sessionIds });
  }

  private invalidateGitCacheForCwd(cwd: string): void {
    const pending = this.gitInvalidateTimers.get(cwd);
    if (pending) {
      clearTimeout(pending.timer);
      this.gitInvalidateTimers.delete(cwd);
    }
    const prefix = `${cwd}|`;
    for (const key of this.gitCache.keys()) {
      if (key.startsWith(prefix)) {
        this.gitCache.delete(key);
      }
    }
  }

  private scheduleAllActiveSessions(): void {
    for (const id of this.watchedSessions) {
      this.scheduleEmit(id);
    }
  }

  /**
   * Throttled emitter: pushes `status.changed` for a given `sessionId` at most
   * once every `throttleMs` (default 250ms), coalescing burst updates into a
   * trailing emit. Background subagent child sessions are skipped unless
   * explicitly watched via `getSnapshot(childSessionId)`.
   */
  scheduleEmit(sessionId: string): void {
    const fastVis = (
      this.sessions as unknown as {
        getSessionVisibilityFast?: (id: string) =>
          | { readonly hidden: boolean; readonly parentSessionId?: string }
          | undefined;
      }
    ).getSessionVisibilityFast?.(sessionId);
    if (fastVis !== undefined) {
      if (fastVis.hidden) return;
      if (fastVis.parentSessionId && !this.watchedSessions.has(sessionId)) {
        return;
      }
    } else {
      const sess = this.sessions.getSession(sessionId);
      if (!sess || sess.status === "disposed" || sess.archived) {
        return;
      }
      if (sess.parentSessionId && !this.watchedSessions.has(sessionId)) {
        return;
      }
    }
    let state = this.throttleBySession.get(sessionId);
    if (!state) {
      state = { lastEmittedAt: 0, timer: null, pending: false };
      this.throttleBySession.set(sessionId, state);
    }

    const now = this.now();
    const elapsed = state.lastEmittedAt > 0 ? now - state.lastEmittedAt : this.throttleMs;

    if (state.timer !== null) {
      state.pending = true;
      return;
    }

    if (elapsed < this.throttleMs) {
      state.pending = true;
      const delay = Math.max(0, this.throttleMs - elapsed);
      state.timer = setTimeout(() => {
        state.timer = null;
        if (state.pending) {
          state.pending = false;
          state.lastEmittedAt = this.now();
          void this.emitSnapshot(sessionId);
        }
      }, delay);
      return;
    }

    state.lastEmittedAt = now;
    void this.emitSnapshot(sessionId);
  }

  private async emitSnapshot(sessionId: string): Promise<void> {
    try {
      const snapshot = await this.getSnapshot(sessionId, { recordWatch: false });
      // A snapshot still being built when the service was disposed must not be broadcast.
      if (snapshot && !this.disposed) {
        this.kernel.events.emit(STATUS_CHANGED_TOPIC, snapshot);
      }
    } catch {
      // Never propagate background status errors to Core event loop.
    }
  }

  private sanitizeCommand(
    cmd: StatusItem["command"],
  ): StatusItem["command"] | undefined {
    if (!cmd || typeof cmd.id !== "string" || cmd.id.trim().length === 0) {
      return undefined;
    }
    if (this.commands && !this.commands.has(cmd.id)) {
      return undefined;
    }
    return cmd;
  }

  private sanitizeItem(item: StatusItem): StatusItem {
    const command = this.sanitizeCommand(item.command);
    const progress =
      item.progress !== undefined
        ? Math.max(0, Math.min(1, item.progress))
        : undefined;
    const menu =
      item.menu && item.menu.length > 0
        ? item.menu
            .map((entry) => {
              const sanitizedCmd = this.sanitizeCommand(entry.command);
              return sanitizedCmd
                ? { ...entry, command: sanitizedCmd }
                : undefined;
            })
            .filter((entry): entry is StatusItemMenuItem => entry !== undefined)
        : undefined;
    return {
      id: item.id,
      group: item.group,
      priority: item.priority,
      text: item.text,
      ...(item.icon ? { icon: item.icon } : {}),
      ...(item.tooltip ? { tooltip: item.tooltip } : {}),
      ...(item.tone && item.tone !== "default" ? { tone: item.tone } : {}),
      ...(progress !== undefined ? { progress } : {}),
      ...(item.segments && item.segments.length > 0
        ? { segments: item.segments }
        : {}),
      ...(item.timing ? { timing: item.timing } : {}),
      ...(item.agentCounts ? { agentCounts: item.agentCounts } : {}),
      ...(command ? { command } : {}),
      ...(menu && menu.length > 0 ? { menu } : {}),
    };
  }

  private async buildGitItem(session: SessionSummary): Promise<StatusItem | null> {
    const isWorktree = Boolean(
      session.worktree?.enabled || session.worktree?.path,
    );
    const worktreeReady = Boolean(session.worktree?.path);
    const worktreeBranch = session.worktree?.branch;
    const cacheKey = `${session.cwd}|${isWorktree ? "1" : "0"}|${worktreeReady ? "1" : "0"}|${worktreeBranch ?? ""}`;
    const now = this.now();
    const cached = this.gitCache.get(cacheKey);
    if (cached && now - cached.at < 4_000) {
      return cached.item;
    }
    const existing = this.inflightGit.get(cacheKey);
    if (existing) {
      return existing;
    }
    const task = this.buildGitItemUncached(session, cacheKey, now, isWorktree, worktreeReady, worktreeBranch)
      .finally(() => {
        this.inflightGit.delete(cacheKey);
      });
    this.inflightGit.set(cacheKey, task);
    return task;
  }

  private async buildGitItemUncached(
    session: SessionSummary,
    cacheKey: string,
    now: number,
    isWorktree: boolean,
    _worktreeReady: boolean,
    worktreeBranch: string | undefined,
  ): Promise<StatusItem | null> {
    try {
      const gs = await this.git.status(session.cwd);
      if (!gs.isRepo) {
        this.setBoundedCache(this.gitCache, cacheKey, { at: now, item: null });
        return null;
      }
      const label =
        (isWorktree && worktreeBranch ? worktreeBranch : undefined) ??
        gs.branch ??
        gs.head ??
        "HEAD";
      const parts: string[] = [label];
      if (typeof gs.ahead === "number" && gs.ahead > 0) {
        parts.push(`↑${gs.ahead}`);
      }
      if (typeof gs.behind === "number" && gs.behind > 0) {
        parts.push(`↓${gs.behind}`);
      }
      const hasGranular =
        (gs.unstagedCount ?? 0) > 0 ||
        (gs.stagedCount ?? 0) > 0 ||
        (gs.untrackedCount ?? 0) > 0;
      if (hasGranular) {
        if (gs.unstagedCount && gs.unstagedCount > 0)
          parts.push(`*${gs.unstagedCount}`);
        if (gs.stagedCount && gs.stagedCount > 0) parts.push(`+${gs.stagedCount}`);
        if (gs.untrackedCount && gs.untrackedCount > 0)
          parts.push(`?${gs.untrackedCount}`);
      } else if (typeof gs.dirtyCount === "number" && gs.dirtyCount > 0) {
        parts.push(`*${gs.dirtyCount}`);
      } else if (gs.dirty) {
        parts.push("*");
      }

      const tooltipParts: string[] = [];
      if (isWorktree) {
        tooltipParts.push("Worktree");
      }
      tooltipParts.push(gs.detached ? `HEAD ${label}` : label);
      if (typeof gs.ahead === "number" && gs.ahead > 0) {
        tooltipParts.push(`↑${gs.ahead}`);
      }
      if (typeof gs.behind === "number" && gs.behind > 0) {
        tooltipParts.push(`↓${gs.behind}`);
      }
      if (gs.unstagedCount && gs.unstagedCount > 0) {
        tooltipParts.push(`*${gs.unstagedCount} modified`);
      }
      if (gs.stagedCount && gs.stagedCount > 0) {
        tooltipParts.push(`+${gs.stagedCount} staged`);
      }
      if (gs.untrackedCount && gs.untrackedCount > 0) {
        tooltipParts.push(`?${gs.untrackedCount} untracked`);
      } else if (
        !hasGranular &&
        typeof gs.dirtyCount === "number" &&
        gs.dirtyCount > 0
      ) {
        tooltipParts.push(`${gs.dirtyCount} uncommitted`);
      }
      if (isWorktree) {
        const wtPath =
          session.worktree?.path ?? session.worktree?.projectWorktreeDir;
        if (wtPath) {
          tooltipParts.push(wtPath);
        }
      }

      const item: StatusItem = {
        id: "git.branch",
        group: "left",
        priority: 100,
        icon: isWorktree ? "git-fork" : "git-branch",
        text: parts.join(" "),
        tooltip: tooltipParts.join(" · "),
        command: { id: "git.branches", input: { cwd: session.cwd } },
      };
      this.setBoundedCache(this.gitCache, cacheKey, { at: now, item });
      return item;
    } catch {
      return null;
    }
  }

  private async buildRuntimeItem(session: SessionSummary): Promise<StatusItem> {
    const now = this.now();
    const cached = this.runtimeCache.get(session.runtimeId);
    if (cached && now - cached.at < 15_000) {
      return cached.item;
    }
    const rt = this.runtimes.get(session.runtimeId);
    if (!rt) {
      const item: StatusItem = {
        id: "runtime.current",
        group: "left",
        priority: 80,
        icon: "cpu",
        text: `${session.runtimeId} · read-only`,
        tone: "danger",
        tooltip: `Runtime "${session.runtimeId}" is unavailable (read-only)`,
      };
      this.runtimeCache.set(session.runtimeId, { at: now, item });
      return item;
    }

    let label = rt.id;
    let version: string | undefined;
    let usable = true;
    let unavailableReason: string | undefined;

    if (typeof rt.describe === "function") {
      try {
        const desc = await rt.describe();
        if (desc.label) label = desc.label;
        version = desc.version;
        usable = isRuntimeUsableState(desc.state);
        unavailableReason = desc.unavailableReason;
      } catch {
        usable = false;
        unavailableReason = `Runtime "${rt.id}" status probe failed`;
      }
    }

    const item: StatusItem = !usable
      ? {
          id: "runtime.current",
          group: "left",
          priority: 80,
          icon: "cpu",
          text: `${label} · read-only`,
          tone: "danger",
          tooltip: unavailableReason ?? `Runtime "${label}" is unavailable (read-only)`,
        }
      : {
          id: "runtime.current",
          group: "left",
          priority: 80,
          icon: "cpu",
          text: label,
          tooltip: version ? `${label} v${version}` : label,
        };
    this.runtimeCache.set(session.runtimeId, { at: now, item });
    return item;
  }

  private async resolveModelContextWindow(
    session: SessionSummary,
  ): Promise<number | undefined> {
    const key = `${session.model?.provider ?? ""}/${session.model?.id ?? ""}`;
    const now = this.now();
    const cached = this.contextWindowCache.get(key);
    if (cached && now - cached.at < 30_000) {
      return cached.value;
    }
    try {
      const list = await this.models.listModels();
      if (session.model) {
        const matched = list.find(
          (m) =>
            m.id === session.model!.id &&
            (!session.model!.provider || m.provider === session.model!.provider),
        );
        if (matched?.contextWindow && matched.contextWindow > 0) {
          this.contextWindowCache.set(key, { at: now, value: matched.contextWindow });
          return matched.contextWindow;
        }
      }
      const tiers = await this.models.getTiers();
      const defaultTier = tiers.find((t) => t.tier === "default");
      if (defaultTier?.model?.contextWindow && defaultTier.model.contextWindow > 0) {
        this.contextWindowCache.set(key, {
          at: now,
          value: defaultTier.model.contextWindow,
        });
        return defaultTier.model.contextWindow;
      }
    } catch {
      // Ignore model lookup errors
    }
    this.contextWindowCache.set(key, { at: now, value: undefined });
    return undefined;
  }

  private async buildContextItem(session: SessionSummary): Promise<StatusItem> {
    const tracker = this.usageBySession.get(session.id);
    const used = tracker?.contextTokens ?? 0;
    const contextWindow = await this.resolveModelContextWindow(session);

    let text: string;
    let progress: number | undefined;
    let tone: StatusItemTone = "default";
    let tooltip: string;

    if (contextWindow && contextWindow > 0) {
      progress = Math.max(0, Math.min(1, used / contextWindow));
      const pct = Math.round(progress * 100);
      text = `${pct}%`;
      if (pct >= 95) {
        tone = "danger";
      } else if (pct >= 80) {
        tone = "warning";
      }
      tooltip = `${formatTokenCount(used)} / ${formatTokenCount(contextWindow)} (${pct}%)`;
    } else {
      progress = 0;
      text = used > 0 ? formatTokenCount(used) : "0%";
      tooltip = `${formatTokenCount(used)} tokens`;
    }

    const segments: StatusProgressSegment[] = [];
    if (used > 0 && contextWindow && contextWindow > 0 && tracker) {
      const fileEst = Math.ceil(tracker.fileChars / CHARS_PER_TOKEN);
      const toolResultEst = Math.ceil(tracker.toolResultChars / CHARS_PER_TOKEN);
      const convEst = Math.ceil(tracker.conversationChars / CHARS_PER_TOKEN);
      const toolCallEst = Math.ceil(tracker.toolCallChars / CHARS_PER_TOKEN);

      const knownDynamic = fileEst + toolResultEst + convEst + toolCallEst;
      const residual = Math.max(0, used - knownDynamic);
      // Runtime built-in system prompt + tool schemas account for residual overhead.
      const systemRaw =
        residual > 0
          ? Math.round(residual * 0.72)
          : Math.round(used * 0.2);
      const toolsRaw =
        toolCallEst +
        (residual > 0 ? residual - systemRaw : Math.round(used * 0.08));

      const rawBuckets: readonly {
        readonly id: string;
        readonly label: string;
        readonly tone: StatusProgressSegment["tone"];
        readonly raw: number;
      }[] = [
        { id: "system", label: "System", tone: "system", raw: systemRaw },
        { id: "tools", label: "Tools", tone: "tools", raw: toolsRaw },
        { id: "files", label: "Files", tone: "files", raw: fileEst },
        {
          id: "toolResults",
          label: "Tool results",
          tone: "toolResults",
          raw: toolResultEst,
        },
        {
          id: "conversation",
          label: "Conversation",
          tone: "conversation",
          raw: convEst,
        },
      ];

      const totalRaw = rawBuckets.reduce((acc, b) => acc + b.raw, 0);
      if (totalRaw > 0) {
        const filledRatio = Math.min(1, used / contextWindow);
        for (const bucket of rawBuckets) {
          if (bucket.raw <= 0) continue;
          const share = bucket.raw / totalRaw;
          const approxTokens = Math.round(used * share);
          segments.push({
            id: bucket.id,
            label: `${bucket.label} ${formatTokenCount(approxTokens)}`,
            ratio: filledRatio * share,
            tone: bucket.tone,
          });
        }
      }
    }

    if (tracker?.lastTokens) {
      const lt = tracker.lastTokens;
      const inputCount = Math.max(0, lt.inputTokens ?? 0);
      const cacheCount =
        Math.max(0, lt.cacheReadTokens ?? 0) +
        Math.max(0, lt.cacheWriteTokens ?? 0);
      const reasoningCount = Math.max(0, lt.reasoningTokens ?? 0);
      const details: string[] = [
        `in ${formatTokenCount(inputCount)}`,
        `out ${formatTokenCount(lt.outputTokens ?? 0)}`,
      ];
      if (cacheCount > 0) {
        details.push(`cache ${formatTokenCount(cacheCount)}`);
      }
      if (reasoningCount > 0) {
        details.push(`reasoning ${formatTokenCount(reasoningCount)}`);
      }
      tooltip = `${tooltip} · ${details.join(", ")}`;
    }

    const caps = this.runtimes.get(session.runtimeId)?.capabilities();
    const menu: StatusItemMenuItem[] = [];
    if (caps?.contextShake) {
      menu.push(
        {
          id: "shake",
          label: "瘦身上下文",
          description: "移除旧的大块工具结果，不调用模型",
          command: {
            id: "session.shake",
            input: { sessionId: session.id, target: "all" },
          },
        },
        {
          id: "shake.images",
          label: "仅移除旧图片",
          description: "移除较早轮次中的图片内容",
          command: {
            id: "session.shake",
            input: { sessionId: session.id, target: "images" },
          },
        },
      );
    }
    menu.push({
      id: "compact",
      label: "压缩上下文",
      description: "由模型总结历史对话以释放空间",
      command: { id: "session.compact", input: { sessionId: session.id } },
    });

    return {
      id: "session.context",
      group: "center",
      priority: 95,
      icon: "gauge",
      text,
      progress,
      ...(segments.length > 0 ? { segments } : {}),
      tone,
      tooltip,
      command: { id: "session.compact", input: { sessionId: session.id } },
      menu,
    };
  }

  private buildTokensItem(session: SessionSummary): StatusItem | null {
    const tracker = this.usageBySession.get(session.id);
    const totalIn = tracker?.totalInputTokens ?? 0;
    const totalOut = tracker?.totalOutputTokens ?? 0;
    const total = totalIn + totalOut;
    if (total <= 0) {
      return {
        id: "session.tokens",
        group: "right",
        priority: 85,
        icon: "arrow-up-down",
        text: "↑0 ↓0",
        tooltip: "Tokens: 0 in · 0 out",
      };
    }

    const tooltipParts = [
      `Input ${formatTokenCount(totalIn)}`,
      `Output ${formatTokenCount(totalOut)}`,
    ];
    if (tracker && tracker.totalCacheReadTokens > 0) {
      tooltipParts.push(`Cache read ${formatTokenCount(tracker.totalCacheReadTokens)}`);
    }
    if (tracker && tracker.totalCacheWriteTokens > 0) {
      tooltipParts.push(`Cache write ${formatTokenCount(tracker.totalCacheWriteTokens)}`);
    }
    if (tracker && tracker.totalReasoningTokens > 0) {
      tooltipParts.push(`Reasoning ${formatTokenCount(tracker.totalReasoningTokens)}`);
    }

    return {
      id: "session.tokens",
      group: "right",
      priority: 85,
      icon: "arrow-up-down",
      text: `↑${formatTokenCount(totalIn)} ↓${formatTokenCount(totalOut)}`,
      tooltip: tooltipParts.join(" · "),
    };
  }

  private buildCacheItem(session: SessionSummary): StatusItem | null {
    const tracker = this.usageBySession.get(session.id);
    if (!tracker) return null;
    const read = tracker.totalCacheReadTokens;
    const denom =
      tracker.totalInputTokens +
      tracker.totalCacheReadTokens +
      tracker.totalCacheWriteTokens;
    if (read <= 0 || denom <= 0) {
      return null;
    }
    const progress = Math.max(0, Math.min(1, read / denom));
    const pct = Math.round(progress * 100);
    return {
      id: "session.cache",
      group: "right",
      priority: 75,
      icon: "zap",
      text: `${pct}%`,
      progress,
      tooltip: `Cache hit ${pct}% · read ${formatTokenCount(read)} · write ${formatTokenCount(tracker.totalCacheWriteTokens)} · input ${formatTokenCount(tracker.totalInputTokens)}`,
    };
  }

  private buildTimeItem(session: SessionSummary): StatusItem {
    const now = this.now();
    const tracker = this.usageBySession.get(session.id);
    const turnStartedAt =
      tracker?.turnStartedAt !== null && tracker?.turnStartedAt !== undefined
        ? tracker.turnStartedAt
        : session.status === "running" && !tracker?.awaitingIdleAfterTurnEnd
          ? now
          : undefined;
    const baseActiveMs = tracker?.activeMs ?? 0;
    const liveTurnMs =
      turnStartedAt !== undefined ? Math.max(0, now - turnStartedAt) : 0;
    const activeMs = baseActiveMs + liveTurnMs;
    const elapsedMs = Math.max(0, now - session.createdAt);
    const hasActivity =
      activeMs > 0 ||
      turnStartedAt !== undefined ||
      session.lastActiveAt !== undefined;
    const displayMs = hasActivity ? activeMs : elapsedMs;

    return {
      id: "session.time",
      group: "right",
      priority: 65,
      icon: "clock",
      text: formatDuration(displayMs),
      timing: {
        baseActiveMs,
        ...(turnStartedAt !== undefined ? { turnStartedAt } : {}),
        sessionCreatedAt: session.createdAt,
      },
      tooltip: hasActivity
        ? `Active ${formatDuration(activeMs)} · Session ${formatDuration(elapsedMs)}`
        : `Session ${formatDuration(elapsedMs)}`,
    };
  }

  private readonly prCache = new Map<
    string,
    {
      readonly checkedAt: number;
      readonly number?: number;
      readonly url?: string;
      readonly state?: string;
      readonly title?: string;
      readonly isDraft?: boolean;
    }
  >();

  private extractMetadataPr(session: SessionSummary): {
    readonly number: number;
    readonly url: string;
    readonly state: string;
    readonly title?: string;
  } | null {
    const raw = session.metadata?.pullRequest;
    if (!raw || typeof raw !== "object") return null;
    const rec = raw as Record<string, unknown>;
    if (
      typeof rec.number !== "number" ||
      !Number.isInteger(rec.number) ||
      rec.number <= 0 ||
      typeof rec.url !== "string" ||
      !rec.url.trim()
    ) {
      return null;
    }
    return {
      number: rec.number,
      url: rec.url.trim(),
      state: typeof rec.state === "string" ? rec.state : "open",
      ...(typeof rec.title === "string" && rec.title.trim()
        ? { title: rec.title.trim() }
        : {}),
    };
  }

  private formatPrStatusItem(pr: {
    readonly number: number;
    readonly url?: string;
    readonly state?: string;
    readonly title?: string;
    readonly isDraft?: boolean;
  }): StatusItem {
    const normalizedState = pr.isDraft
      ? "draft"
      : (pr.state ?? "open").toLowerCase();
    const stateDisplay =
      normalizedState === "merged"
        ? "MERGED"
        : normalizedState === "closed"
          ? "CLOSED"
          : normalizedState === "draft"
            ? "DRAFT"
            : "OPEN";
    const titlePart = pr.title ? ` ${pr.title}` : "";
    return {
      id: "git.pr",
      group: "left",
      priority: 92,
      icon: "git-pull-request",
      text: `PR #${pr.number}`,
      tone: "default",
      tooltip: pr.url
        ? `Pull Request #${pr.number}${titlePart} (${stateDisplay}) · ${pr.url}`
        : `Pull Request #${pr.number}${titlePart} (${stateDisplay})`,
      ...(pr.url
        ? {
            command: {
              id: "ui.openExternal",
              input: { url: pr.url },
            },
          }
        : {}),
    };
  }

  private async buildPrItem(session: SessionSummary): Promise<StatusItem | null> {
    const metaPr = this.extractMetadataPr(session);
    if (metaPr) {
      return this.formatPrStatusItem(metaPr);
    }
    if (!session.cwd) return null;
    const now = this.now();
    const cached = this.prCache.get(session.cwd);
    if (cached && now - cached.checkedAt < 60_000) {
      if (!cached.number) return null;
      return this.formatPrStatusItem({
        number: cached.number,
        ...(cached.url ? { url: cached.url } : {}),
        ...(cached.state ? { state: cached.state } : {}),
        ...(cached.title ? { title: cached.title } : {}),
        ...(cached.isDraft ? { isDraft: cached.isDraft } : {}),
      });
    }

    const existingPr = this.inflightPr.get(session.cwd);
    if (existingPr) {
      return existingPr;
    }
    const prTask = this.buildPrItemUncached(session.cwd, now).finally(() => {
      this.inflightPr.delete(session.cwd);
    });
    this.inflightPr.set(session.cwd, prTask);
    return prTask;
  }

  private async buildPrItemUncached(
    cwd: string,
    now: number,
  ): Promise<StatusItem | null> {
    const session = { cwd } as SessionSummary;

    const prInfo = await new Promise<{
      number?: number;
      url?: string;
      state?: string;
      title?: string;
      isDraft?: boolean;
    }>((resolve) => {
      execFile(
        "gh",
        ["pr", "view", "--json", "number,url,state,title,isDraft"],
        { cwd: session.cwd, timeout: 2500 },
        (err, stdout) => {
          if (err || !stdout) {
            resolve({});
            return;
          }
          try {
            const parsed = JSON.parse(String(stdout)) as {
              number?: unknown;
              url?: unknown;
              state?: unknown;
              title?: unknown;
              isDraft?: unknown;
            };
            resolve({
              ...(typeof parsed.number === "number" ? { number: parsed.number } : {}),
              ...(typeof parsed.url === "string" ? { url: parsed.url } : {}),
              ...(typeof parsed.state === "string" ? { state: parsed.state } : {}),
              ...(typeof parsed.title === "string" ? { title: parsed.title } : {}),
              ...(typeof parsed.isDraft === "boolean" ? { isDraft: parsed.isDraft } : {}),
            });
          } catch {
            resolve({});
          }
        },
      );
    });
    this.setBoundedCache(this.prCache, session.cwd, { checkedAt: now, ...prInfo });
    if (!prInfo.number) return null;
    return this.formatPrStatusItem({
      number: prInfo.number,
      ...(prInfo.url ? { url: prInfo.url } : {}),
      ...(prInfo.state ? { state: prInfo.state } : {}),
      ...(prInfo.title ? { title: prInfo.title } : {}),
      ...(prInfo.isDraft ? { isDraft: prInfo.isDraft } : {}),
    });
  }

  private buildModelItem(session: SessionSummary): StatusItem | null {
    if (!session.model) return null;
    const shortId = session.model.id.includes("/")
      ? session.model.id.slice(session.model.id.lastIndexOf("/") + 1)
      : session.model.id;
    const effort =
      session.thinkingLevel && session.thinkingLevel !== "off"
        ? ` · ${session.thinkingLevel}`
        : "";
    const baseTooltip = `${session.model.provider}/${session.model.id}${session.thinkingLevel ? ` (thinking: ${session.thinkingLevel})` : ""}`;
    return {
      id: "session.model",
      group: "left",
      priority: 88,
      icon: "sparkles",
      text: `${shortId}${effort}`,
      tooltip: baseTooltip,
    };
  }

  private buildPermissionItem(session: SessionSummary): StatusItem {
    const mode = session.permissionMode;
    const labels: Record<string, string> = {
      review: "严格审阅",
      default: "需审批",
      auto: "自动编辑",
      turbo: "完全自动",
    };
    return {
      id: "session.permission",
      group: "left",
      priority: 72,
      icon: "shield",
      text: labels[mode] ?? mode,
      tone: mode === "turbo" ? "warning" : "default",
      tooltip: `权限模式：${labels[mode] ?? mode} (${mode})`,
    };
  }

  private buildTeamAgentsItem(session: SessionSummary): StatusItem | null {
    const agentSvc = this.kernel.services.tryGet<AgentService>("agents");
    if (!agentSvc) return null;
    const all = agentSvc.listAgents({ sessionId: session.id });
    if (all.length === 0) return null;
    const agentCounts = countSessionAgents(all);
    if (
      agentCounts.running === 0 &&
      agentCounts.waitingApproval === 0 &&
      agentCounts.queued === 0
    ) {
      return null;
    }
    const parts: string[] = [];
    if (agentCounts.running > 0) parts.push(`${agentCounts.running} 运行`);
    if (agentCounts.waitingApproval > 0) {
      parts.push(`${agentCounts.waitingApproval} 待审批`);
    }
    if (agentCounts.queued > 0) parts.push(`${agentCounts.queued} 排队`);
    return {
      id: "team.agents",
      group: "left",
      priority: 65,
      icon: "users",
      text: `队员 ${parts.join(" · ")}`,
      tone: agentCounts.waitingApproval > 0 ? "warning" : "default",
      tooltip: `当前会话队员：${agentCounts.running} 运行中，${agentCounts.waitingApproval} 待审批，${agentCounts.queued} 排队中，共 ${agentCounts.total} 名`,
      agentCounts,
    };
  }

  private buildTeamModeItem(session: SessionSummary): StatusItem | null {
    const teamModeSvc = this.kernel.services.tryGet<{
      getStatus(
        sessionId: string,
        cwdOverride?: string,
      ): {
        readonly mode: "on" | "off";
        readonly tier?: "light" | "full";
        readonly guardEnabled: boolean;
        readonly configErrors: readonly string[];
      };
      getRigorStatus?: (options?: {
        readonly sessionId?: string;
        readonly cwd?: string;
      }) => {
        readonly default: "self" | "standard" | "strict";
        readonly raised?: "self" | "standard" | "strict";
      };
    }>("teamMode");
    if (teamModeSvc && typeof teamModeSvc.getStatus === "function") {
      const state = teamModeSvc.getStatus(session.id, session.cwd);
      const hasErrors = state.configErrors.length > 0;
      const modeLabel = state.mode === "on" ? "团队" : "主控边界";
      const rigorInfo = teamModeSvc.getRigorStatus?.({
        sessionId: session.id,
        cwd: session.cwd,
      });
      const rigor =
        rigorInfo?.raised ??
        rigorInfo?.default ??
        (state.tier === "full" ? "strict" : "standard");
      const rigorLabel =
        rigor === "strict" ? "严格" : rigor === "self" ? "自检" : "标准";
      const guardLabel = state.guardEnabled ? "边界开" : "边界关";
      if (state.mode === "off" && !state.guardEnabled && !hasErrors) {
        return null;
      }
      return {
        id: "team.mode",
        group: "left",
        priority: 55,
        icon: "layers",
        text: hasErrors
          ? "团队 · 异常"
          : state.mode === "on"
            ? `${modeLabel} · ${rigorLabel}`
            : modeLabel,
        ...(hasErrors ? { tone: "danger" as const } : {}),
        tooltip: hasErrors
          ? `团队配置异常：${state.configErrors.join("; ")}`
          : `团队模式：${state.mode} · 严谨度：${rigor} · 主控边界：${guardLabel}`,
      };
    }
    const cfgSvc = this.kernel.services.tryGet<LayeredConfigService>("config.layered");
    if (!cfgSvc) return null;
    const teamCfg = cfgSvc.getEffectiveConfig(session.cwd).team;
    if (!teamCfg.enabled) return null;
    const flowMode = teamCfg.flow.team;
    const rigor = teamCfg.rigor.default;
    const guardOn = teamCfg.guard.enabled;
    if (flowMode === "off" && !guardOn) return null;
    const modeLabel =
      flowMode === "on"
        ? "团队"
        : flowMode === "auto"
          ? "团队自动"
          : "主控边界";
    const rigorLabel = rigor === "strict" ? "严格" : rigor === "self" ? "自检" : "标准";
    const guardLabel = guardOn ? "边界开" : "边界关";
    return {
      id: "team.mode",
      group: "left",
      priority: 55,
      icon: "layers",
      text: flowMode === "off" ? modeLabel : `${modeLabel} · ${rigorLabel}`,
      tooltip: `团队模式：${flowMode} · 严谨度：${rigor} · 主控边界：${guardLabel}`,
    };
  }

  private async buildUsageItem(
    session: SessionSummary,
    usageDisplay: StatusUsageDisplayMode,
  ): Promise<StatusItem | null> {
    const provider = session.model?.provider?.trim();
    if (!provider) return null;
    const modelId = session.model?.id;
    const servedModelId =
      session.servedModel?.id &&
      (!modelId ||
        !session.servedModel.via ||
        session.servedModel.via === modelId)
        ? session.servedModel.id
        : undefined;
    try {
      const report = await this.models.getProviderUsage(provider, {
        sessionId: session.id,
        ...(modelId ? { modelId } : {}),
        ...(servedModelId ? { servedModelId } : {}),
        cwd: session.cwd,
      });
      if (!report) return null;
      return formatUsageReportToStatusItem(report, this.now(), { usageDisplay });
    } catch {
      return null;
    }
  }

  private buildCostItem(session: SessionSummary): StatusItem | null {
    const rt = this.runtimes.get(session.runtimeId);
    if (!rt?.capabilities().costTracking) {
      return null;
    }
    const tracker = this.usageBySession.get(session.id);
    const cost = tracker?.totalCost ?? 0;
    const formatted = formatUsd(cost);
    return {
      id: "session.cost",
      group: "right",
      priority: 70,
      icon: "coins",
      text: formatted,
      tooltip: `Session cost: ${formatted}`,
    };
  }

  private async collectPluginItems(
    ctx: StatusContributorContext,
  ): Promise<StatusItem[]> {
    const entries = this.kernel.contributions.getEntries<unknown>(
      STATUS_CONTRIBUTION_POINT,
    );
    if (entries.length === 0) {
      return [];
    }

    const collected: StatusItem[] = [];

    await Promise.all(
      entries.map(async (entry, idx) => {
        const key = isContributorObject(entry.item)
          ? entry.item.id
          : `${entry.owner}#${idx}`;
        try {
          if (isValidStatusItem(entry.item)) {
            collected.push(this.sanitizeItem(entry.item));
            return;
          }
          if (!isContributorObject(entry.item)) {
            this.recordFailure(key);
            return;
          }

          const contributor = entry.item;
          const result = await new Promise<
            StatusItem | readonly StatusItem[] | null | undefined
          >((resolve, reject) => {
            let settled = false;
            const timer = setTimeout(() => {
              if (!settled) {
                settled = true;
                reject(
                  new Error(
                    `Status contributor "${key}" timed out after ${this.contributorTimeoutMs}ms`,
                  ),
                );
              }
            }, this.contributorTimeoutMs);

            try {
              Promise.resolve(contributor.provide(ctx)).then(
                (val) => {
                  if (!settled) {
                    settled = true;
                    clearTimeout(timer);
                    resolve(val);
                  }
                },
                (err) => {
                  if (!settled) {
                    settled = true;
                    clearTimeout(timer);
                    reject(err);
                  }
                },
              );
            } catch (syncErr) {
              if (!settled) {
                settled = true;
                clearTimeout(timer);
                reject(syncErr);
              }
            }
          });

          if (!result) return;
          const list = Array.isArray(result) ? result : [result];
          for (const item of list) {
            if (isValidStatusItem(item)) {
              collected.push(this.sanitizeItem(item));
            }
          }
        } catch {
          this.recordFailure(key);
        }
      }),
    );

    return collected;
  }

  private touchWatchedSession(sessionId: string): void {
    const MAX_WATCHED_SESSIONS = 16;
    if (this.watchedSessions.has(sessionId)) {
      this.watchedSessions.delete(sessionId);
    } else if (this.watchedSessions.size >= MAX_WATCHED_SESSIONS) {
      const oldest = this.watchedSessions.values().next().value;
      if (oldest !== undefined) {
        this.watchedSessions.delete(oldest);
      }
    }
    this.watchedSessions.add(sessionId);
  }

  async getSnapshot(
    sessionId?: string,
    options?: { readonly recordWatch?: boolean },
  ): Promise<StatusSnapshot> {
    if (sessionId && options?.recordWatch !== false) {
      this.touchWatchedSession(sessionId);
    }
    const cfg = this.getConfig();
    let targetSession: SessionSummary | undefined;

    if (sessionId && sessionId.trim().length > 0) {
      targetSession = this.sessions.getSession(sessionId.trim());
      if (!targetSession) {
        throw new AppError(
          "SESSION_NOT_FOUND",
          -32001,
          `Session "${sessionId}" not found`,
          { sessionId },
        );
      }
    } else {
      // Pick most recently created non-disposed, non-archived session
      const active = this.sessions
        .listSessions()
        .filter((s) => s.status !== "disposed" && !s.archived)
        .sort((a, b) => b.createdAt - a.createdAt);
      targetSession = active[0];
    }

    if (!targetSession) {
      return {
        sessionId: sessionId ?? "",
        enabled: cfg.enabled,
        preset: cfg.preset,
        hidden: cfg.hidden,
        leftOrder: cfg.leftOrder,
        centerOrder: cfg.centerOrder,
        rightOrder: cfg.rightOrder,
        usageDisplay: cfg.usageDisplay,
        items: [],
        updatedAt: this.now(),
      };
    }

    if (!cfg.enabled) {
      return {
        sessionId: targetSession.id,
        enabled: false,
        preset: cfg.preset,
        hidden: cfg.hidden,
        leftOrder: cfg.leftOrder,
        centerOrder: cfg.centerOrder,
        rightOrder: cfg.rightOrder,
        usageDisplay: cfg.usageDisplay,
        items: [],
        updatedAt: this.now(),
      };
    }

    await this.ensureSessionHydrated(targetSession.id);

    const hiddenSet = new Set(cfg.hidden);

    const [gitItem, prItem, runtimeItem, contextItem, usageItem, pluginItems] =
      await Promise.all([
        hiddenSet.has("git.branch")
          ? Promise.resolve(null)
          : this.buildGitItem(targetSession),
        hiddenSet.has("git.pr")
          ? Promise.resolve(null)
          : this.buildPrItem(targetSession),
        hiddenSet.has("runtime.current")
          ? Promise.resolve(null)
          : this.buildRuntimeItem(targetSession),
        hiddenSet.has("session.context")
          ? Promise.resolve(null)
          : this.buildContextItem(targetSession),
        hiddenSet.has("session.usage")
          ? Promise.resolve(null)
          : this.buildUsageItem(targetSession, cfg.usageDisplay ?? "used"),
        this.collectPluginItems({
          sessionId: targetSession.id,
          cwd: targetSession.cwd,
          runtimeId: targetSession.runtimeId,
        }),
      ]);

    const modelItem = this.buildModelItem(targetSession);
    const permissionItem = this.buildPermissionItem(targetSession);
    const hasPluginAgentsItem = pluginItems.some(
      (i) => i.id === "team.agents" || i.id === "agents.count",
    );
    const teamAgentsItem = hasPluginAgentsItem
      ? null
      : this.buildTeamAgentsItem(targetSession);
    const hasPluginTeamModeItem = pluginItems.some((i) => i.id === "team.mode");
    const teamModeItem = hasPluginTeamModeItem
      ? null
      : this.buildTeamModeItem(targetSession);
    const tokensItem = this.buildTokensItem(targetSession);
    const cacheItem = this.buildCacheItem(targetSession);
    const costItem = this.buildCostItem(targetSession);
    const timeItem = this.buildTimeItem(targetSession);

    const groupOverride = new Map<string, StatusItemGroup>();
    const orderIndex = new Map<string, number>();

    const registerOrder = (
      ids: readonly string[] | undefined,
      group: StatusItemGroup,
    ) => {
      if (!ids) return;
      ids.forEach((id, idx) => {
        if (!groupOverride.has(id)) {
          groupOverride.set(id, group);
          orderIndex.set(id, idx);
        }
      });
    };

    registerOrder(cfg.leftOrder, "left");
    registerOrder(cfg.rightOrder, "right");

    const rawItems: StatusItem[] = [];
    for (const candidate of [
      gitItem,
      prItem,
      modelItem,
      permissionItem,
      teamAgentsItem,
      teamModeItem,
      runtimeItem,
      contextItem,
      usageItem,
      tokensItem,
      cacheItem,
      costItem,
      timeItem,
      ...pluginItems,
    ]) {
      if (candidate && !hiddenSet.has(candidate.id)) {
        const sanitized = this.sanitizeItem(candidate);
        if (sanitized.id === "session.context") {
          rawItems.push({ ...sanitized, group: "center" });
          continue;
        }
        const overriddenGroup = groupOverride.get(sanitized.id);
        rawItems.push(
          overriddenGroup && overriddenGroup !== sanitized.group
            ? { ...sanitized, group: overriddenGroup }
            : sanitized,
        );
      }
    }

    // Deduplicate by id (first wins — built-in items take precedence over plugins)
    const seen = new Set<string>();
    const deduped: StatusItem[] = [];
    for (const item of rawItems) {
      if (!seen.has(item.id)) {
        seen.add(item.id);
        deduped.push(item);
      }
    }

    const groupRank: Record<StatusItemGroup, number> = {
      left: 0,
      center: 1,
      right: 2,
    };

    const anchorTimeRightmost = cfg.preset !== "custom";
    const timeIdx = orderIndex.get("session.time");
    const effectiveOrderIndex = (item: StatusItem): number | undefined => {
      const explicit = orderIndex.get(item.id);
      if (explicit !== undefined) return explicit;
      if (
        anchorTimeRightmost &&
        item.group === "right" &&
        timeIdx !== undefined
      ) {
        return timeIdx - 0.5;
      }
      return undefined;
    };

    deduped.sort((a, b) => {
      if (a.group !== b.group) {
        return groupRank[a.group] - groupRank[b.group];
      }
      const idxA = effectiveOrderIndex(a);
      const idxB = effectiveOrderIndex(b);
      if (idxA !== undefined && idxB !== undefined && idxA !== idxB) {
        return idxA - idxB;
      }
      if (idxA !== undefined && idxB === undefined) return -1;
      if (idxB !== undefined && idxA === undefined) return 1;
      return b.priority - a.priority;
    });

    return {
      sessionId: targetSession.id,
      enabled: true,
      preset: cfg.preset,
      hidden: cfg.hidden,
      leftOrder: cfg.leftOrder,
      centerOrder: cfg.centerOrder,
      rightOrder: cfg.rightOrder,
      usageDisplay: cfg.usageDisplay,
      items: deduped,
      updatedAt: this.now(),
    };
  }

  dispose(): void {
    this.disposed = true;
    if (this.activeTickTimer !== null) {
      clearInterval(this.activeTickTimer);
      this.activeTickTimer = null;
    }
    for (const unsub of this.unsubs) {
      unsub();
    }
    this.unsubs.length = 0;
    for (const pending of this.gitInvalidateTimers.values()) {
      clearTimeout(pending.timer);
    }
    this.gitInvalidateTimers.clear();
    for (const state of this.throttleBySession.values()) {
      if (state.timer) {
        clearTimeout(state.timer);
      }
    }
    this.throttleBySession.clear();
  }
}
