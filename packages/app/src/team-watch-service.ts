import * as crypto from "node:crypto";
import * as path from "node:path";
import type { Kernel, Unsubscribe } from "@mira/kernel";
import { resolveContextTokens, type ModelRef } from "@mira/runtime-api";
import type { AgentRecord, Store } from "@mira/store-api";
import type { AgentService } from "./agent-service.ts";
import { resolveAuxModelSpec } from "./aux-model-service.ts";
import {
  renderPromptTemplate,
  resolveForRole,
  type LayeredConfigService,
  type PromptTemplateRegistry,
  type TeamConfig,
} from "./config/index.ts";
import {
  HOOK_EXTENSION_POINT,
  type HookHandler,
  type HookInvocation,
  type HookVerdict,
} from "./hook-service.ts";
import { createCoreTranslator } from "./i18n/index.ts";
import type { MiraConfigStore } from "./mira-config.ts";
import type { ModelService } from "./model-service.ts";
import { shellAnalysis } from "./powershell-analysis.ts";
import { hasPathGlobMagic, matchPathGlob } from "./path-glob.ts";
import type { NotificationService } from "./notification-service.ts";
import type { SessionInboxService } from "./session-inbox.ts";
import { detectUnboundedFollowCommand } from "./tools/bash-tool.ts";
import {
  SESSION_EVENT_TOPIC,
  type SessionInboxNotice,
  type SessionRuntimeEventPayload,
  type SessionService,
} from "./session-service.ts";

export const TEAM_ALERT_TOPIC = "team.alert";
export const TEAM_ALERT_KV_PREFIX = "team-alert:";

export type TeamAlertRule =
  | "hardCap"
  | "handoffNoticeAt"
  | "sleepPoll"
  | "repeatLimit"
  | "replyMaxChars"
  | "stall"
  | "externalWait"
  | "memberCommands"
  | "memberDelivery"
  | "memberWritePaths"
  | "scriptGuard";

/** Rules whose enforced block hands the member its own fix; the lead need not react. */
const MEMBER_SELF_CORRECTED_RULES: Readonly<Partial<Record<TeamAlertRule, true>>> = {
  sleepPoll: true,
  repeatLimit: true,
  scriptGuard: true,
  memberCommands: true,
  memberWritePaths: true,
};

export interface TeamAlertRecord {
  readonly id: string;
  readonly agentId: string;
  readonly agentName: string;
  readonly parentSessionId: string;
  readonly role: string;
  readonly rule: TeamAlertRule;
  readonly severity: "warning" | "error";
  readonly enforced: boolean;
  readonly message: string;
  readonly suggestion: string;
  readonly timestamp: number;
  readonly lastTimestamp?: number;
  readonly count?: number;
  readonly judgeModel?: string;
}

/** Repeat-block escalation state for one command signature. */
interface RepeatBlockState {
  /** How many times this exact signature has been blocked already. */
  count: number;
  /** Last time this signature was blocked, used for TTL pruning. */
  lastAt: number;
  /** Last time a `repeatLimit` alert was emitted for this signature, used for throttling. */
  alertedAt: number;
  /** Whether the one-shot forced delivery turn has already been triggered. */
  forcedStop: boolean;
}

interface AgentWatchTracker {
  readonly recentCommands: string[];
  /** Signatures of the latest tool calls, used to tell progress from looping at the request cap. */
  readonly recentToolCalls: string[];
  /** Per-command signature (`bash:<cmd>`) repeat-block escalation state. */
  readonly repeatBlocks: Map<string, RepeatBlockState>;
  /** Per-rule enforced interception counts within this agent session. */
  readonly ruleBlockCounts: Map<string, number>;
  handoffNotified: boolean;
  hardCapTriggered: boolean;
  /** A hardCap stop was requested for the running turn; cleared on `turn.end`. */
  hardCapStopping: boolean;
  /**
   * Cumulative hardCap denials across all turns after the forced delivery was queued.
   * Never reset on `turn.end`, so later lead follow-ups cannot earn fresh denial budgets.
   */
  hardCapDenials: number;
  /**
   * Disallowed tool call IDs started after `hardCapTriggered` in the current turn.
   * Cleared on `turn.end`; if any finishes without a `tool.before` hardCap denial
   * (e.g. native runtime tools), the turn is aborted immediately.
   */
  readonly hardCapPendingTools: Set<string>;
  sleepPollCount: number;
  sleepPollForcedStop: boolean;
  stallAlertedAt?: number;
  externalWaitAlertedAt?: number;
}

// A blocked repeated command is corrective feedback, not a tool failure. Plugins that
// collect tool metrics use the `[correction]` prefix to leave these results out of error counts.
const CORRECTION_PREFIX = "[correction]";

/** Minimum gap between repeat-limit alerts for one command signature. */
const REPEAT_ALERT_THROTTLE_MS = 60_000;

/** Identical repeat-limit blocks for one command before the member is force-stopped. */
const REPEAT_LOOP_STOP_AFTER = 4;

/** Blocked sleep-poll attempts before the member turn is force-stopped. */
const SLEEP_POLL_LOOP_STOP_AFTER = 4;

/** A member still making progress at its request cap may use up to this multiple of the cap. */
const HARD_CAP_PROGRESS_FACTOR = 1.5;

/** Latest tool calls inspected for progress, and how many of them must differ. */
const PROGRESS_WINDOW = 20;
const PROGRESS_MIN_DISTINCT = 14;

/** Cumulative hardCap denials after the forced delivery was queued before aborting the turn. */
const HARD_CAP_DENIALS_STOP_AFTER = 3;

/** Signature age after which repeat-block escalation state resets. */
const REPEAT_BLOCK_STATE_TTL_MS = 10 * 60_000;

/** Upper bound of tracked command signatures, so a pathological loop cannot grow memory. */
const REPEAT_BLOCK_MAX_SIGNATURES = 32;

/** Commands that read file/JSON state via a throwaway interpreter one-liner instead of the tools. */
const OPPORTUNISTIC_SCRIPT_RE = /^\s*(python3?|node|bun|deno|ruby|perl)\s+-\S*c\b/;

const SOURCE_FILE_EXT_RE =
  /\.(ts|tsx|js|jsx|mjs|cjs|py|rs|go|java|kt|swift|c|cc|cpp|h|hpp|rb|php|cs|vue|svelte)\b/i;

const SCRIPT_SOURCE_MUTATION_PATTERNS: readonly RegExp[] = [
  /\bsed\s+-i(?:\s|$)[^\n]*\.(ts|tsx|js|jsx|py|rs|go|java|swift|c|cpp|rb|vue|svelte)\b/i,
  /\bperl\s+-[a-z]*i[a-z]*\b[^\n]*\.(ts|tsx|js|jsx|py|rs|go)\b/i,
  /\bpython3?\s+-c\b[^\n]*(write_text|open\s*\([^)]*['"]w)/i,
  /\bnode\s+-e\b[^\n]*(writeFileSync|writeFile|appendFileSync)/i,
  /\bcat\s+<<[^\n]*>\s*[^\s]*\.(ts|tsx|js|jsx|py|rs|go|vue|svelte)\b/i,
  // Redirect / tee overwriting a source file (e.g. `git show REV:a.ts > a.ts`); temp/, /tmp and
  // /dev targets stay allowed so old versions can still be dumped for comparison.
  /(?:(?<![<>&=\d-])>{1,2}|\btee\s+(?:-a\s+)?)\s*["']?(?!(?:\.\/)?temp\/|\/tmp\/|\/dev\/)[^\s;&|"'<>]*\.(ts|tsx|js|jsx|mjs|cjs|py|rs|go|java|kt|swift|c|cc|cpp|h|hpp|rb|php|cs|vue|svelte)(?=$|[\s;&|"')])/i,
];

/** Roles that touch the working tree and so must not rewrite source files through scripts. */
function isScriptGuardRole(role: string): boolean {
  const lower = role.trim().toLowerCase();
  return (
    lower === "task" ||
    lower === "coder" ||
    lower.startsWith("coder-") ||
    lower === "developer" ||
    lower === "engineer" ||
    lower === "qa" ||
    lower.startsWith("qa-") ||
    lower === "reviewer" ||
    lower.startsWith("reviewer-") ||
    lower.startsWith("verifier")
  );
}

/** A role-keyed rule (`coder: [...]`) applies to that role and its `<role>-*` variants. */
function memberRoleKeyMatches(roleKey: string, role: string): boolean {
  return roleKey === "*" || roleKey === role || role.startsWith(`${roleKey}-`);
}

interface MemberCommandRule {
  readonly pattern: string;
  readonly reason?: string;
  /** Role-keyed rules are case-sensitive multiline (OMP `guard.yml`); legacy keys are case-insensitive. */
  readonly flags: string;
}

/**
 * `team.watch.memberCommands` accepts two shapes:
 * - legacy `{ <regex>: <reason> | { reason } }`, applied to every member;
 * - OMP `{ <role>: [ { pattern, reason } | <regex> ] }`, applied to that role.
 */
function memberCommandRulesFor(
  config: Readonly<Record<string, unknown>>,
  role: string,
): MemberCommandRule[] {
  const rules: MemberCommandRule[] = [];
  for (const [key, value] of Object.entries(config)) {
    if (Array.isArray(value)) {
      if (!memberRoleKeyMatches(key, role)) continue;
      for (const entry of value) {
        if (typeof entry === "string" && entry.trim()) {
          rules.push({ pattern: entry, flags: "m" });
        } else if (entry && typeof entry === "object") {
          const rec = entry as Record<string, unknown>;
          if (typeof rec.pattern !== "string" || !rec.pattern.trim()) continue;
          rules.push({
            pattern: rec.pattern,
            reason: typeof rec.reason === "string" ? rec.reason : undefined,
            flags: "m",
          });
        }
      }
    } else if (key.trim() && value !== null && value !== false) {
      const reason =
        typeof value === "string"
          ? value
          : value && typeof value === "object" &&
              typeof (value as Record<string, unknown>).reason === "string"
            ? String((value as Record<string, unknown>).reason)
            : undefined;
      rules.push({ pattern: key, reason, flags: "i" });
    }
  }
  return rules;
}

const HARD_CAP_WRITE_TOOL_NAMES = new Set([
  "write",
  "edit",
  "write_file",
  "edit_file",
  "write_to_file",
  "replace_file_content",
  "multi_replace_file_content",
]);

const HARD_CAP_PATH_ARG_KEYS = [
  "path",
  "Path",
  "TargetFile",
  "targetFile",
  "filePath",
  "file_path",
] as const;

function isHandoffTargetPath(rawPath: string): boolean {
  const lower = rawPath.replace(/\\/g, "/").toLowerCase();
  return (
    lower.includes("handoff") ||
    lower.startsWith("temp/") ||
    lower.includes("/temp/")
  );
}

function extractToolPathArg(args: unknown): string | undefined {
  if (!args || typeof args !== "object" || Array.isArray(args)) return undefined;
  const rec = args as Record<string, unknown>;
  for (const key of HARD_CAP_PATH_ARG_KEYS) {
    const val = rec[key];
    if (typeof val === "string" && val.trim().length > 0) return val.trim();
  }
  return undefined;
}

function isHardCapAllowedTool(toolName: string, args: unknown): boolean {
  const lower = toolName.trim().toLowerCase();
  if (lower === "yield") return true;
  if (!HARD_CAP_WRITE_TOOL_NAMES.has(lower)) return false;
  const targetPath = extractToolPathArg(args);
  return targetPath !== undefined && isHandoffTargetPath(targetPath);
}

interface BashRepeatAdvice {
  readonly match: RegExp;
  readonly readOnly: boolean;
  readonly advice: string;
}

/** Read-only inspection commands: safe to run more often, and each has a dedicated tool. */
const BASH_REPEAT_ADVICE: readonly BashRepeatAdvice[] = [
  {
    match: /(?:^|[;&|]\s*)ls\b/,
    readOnly: true,
    advice: 'use the `glob` tool (e.g. `glob "src/**/*.ts"`) to list files instead of `ls`',
  },
  {
    match: /\bfind\s/,
    readOnly: true,
    advice: 'use the `glob` tool (e.g. `glob "**/*.md"`) instead of `find`',
  },
  {
    match: /\b(?:cat|head|tail|less|more)\s/,
    readOnly: true,
    advice:
      "use the `read` tool (`path`, `path:start-end`, `path:outline`) instead of `cat`/`head`/`tail`",
  },
  {
    match: /\b(?:rg|grep)\b/,
    readOnly: true,
    advice: "use the `grep` tool instead of shell `grep`/`rg`",
  },
  {
    match: /\bsed\s+-n\b/,
    readOnly: true,
    advice: "use `read` with a line range (`path:start-end`) instead of `sed -n`",
  },
  {
    match: /\bgit\s+(?:status|diff|log|show)\b/,
    readOnly: true,
    advice:
      "use the virtual reads `git://status` / `git://diff` or `read` (e.g. `src/a.ts:40-80`) instead of repeated `git status|diff|log`",
  },
];

function matchBashRepeatAdvice(command: string): BashRepeatAdvice | undefined {
  return BASH_REPEAT_ADVICE.find((entry) => entry.match.test(command));
}

function detectSleepPollSeconds(command: string): number | null {
  const trimmed = command.trim();
  let maxSeconds: number | null = null;
  const consider = (raw: string | undefined) => {
    const seconds = Number.parseFloat(raw ?? "0");
    if (Number.isFinite(seconds) && (maxSeconds === null || seconds > maxSeconds)) {
      maxSeconds = seconds;
    }
  };
  // Standalone sleep invocations at a command boundary, including chained commands.
  // Quoted spans are blanked first so `git commit -m "fix; sleep 10"` is not a sleep.
  // (Polling loops below keep scanning the raw text, as before, so
  // `sh -c 'while …; do sleep 5; done'` stays caught.)
  const unquoted = trimmed.replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, (q) => " ".repeat(q.length));
  const sleepCommand = /(?:^|[;&|\n(]\s*|\b(?:then|do)\s+)sleep\s+(\d+(?:\.\d+)?)\b/g;
  for (const match of unquoted.matchAll(sleepCommand)) {
    consider(match[1]);
  }
  // Polling loops with sleep inside.
  const loopSleep = /\b(while|until|for)\b[\s\S]*?\bsleep\s+(\d+(?:\.\d+)?)\b/g;
  for (const match of trimmed.matchAll(loopSleep)) {
    consider(match[2]);
  }
  return maxSeconds;
}

function matchSimpleGlob(target: string, pattern: string): boolean {
  const normalized = target.replace(/\\/g, "/");
  const p = pattern.trim().replace(/\\/g, "/");
  if (!p) return false;
  if (!hasPathGlobMagic(p) && normalized.includes(p)) return true;
  return matchPathGlob(normalized, p, { mode: "segment", caseInsensitive: true });
}

export interface TeamWatchServiceOptions {
  readonly sweepIntervalMs?: number;
}

export class TeamWatchService {
  private readonly kernel: Kernel;
  private readonly trackers = new Map<string, AgentWatchTracker>();
  private readonly alerts: TeamAlertRecord[] = [];
  private readonly maxAlerts = 200;
  private readonly unsubs: Unsubscribe[] = [];
  private readonly sweepTimer?: ReturnType<typeof setInterval>;

  constructor(kernel: Kernel, options: TeamWatchServiceOptions = {}) {
    this.kernel = kernel;

    // Register T11 watch hook idempotently
    const existingHooks = kernel.contributions.getAll<{ readonly id?: string }>(
      HOOK_EXTENSION_POINT,
    );
    if (!existingHooks.some((h) => h?.id === "core.team-watch")) {
      kernel.contributions.add(
        HOOK_EXTENSION_POINT,
        this.createWatchHook(),
        "core",
      );
    }

    // Listen to child session usage, tool lifecycle, & turn.end events
    this.unsubs.push(
      kernel.events.on(SESSION_EVENT_TOPIC, (raw) => {
        const payload = raw as SessionRuntimeEventPayload | undefined;
        if (!payload?.sessionId || !payload.event) return;
        if (payload.event.type === "usage") {
          void this.handleChildUsageEvent(payload.sessionId, payload.event);
        } else if (payload.event.type === "tool.start") {
          void this.handleChildToolStart(payload.sessionId, payload.event);
        } else if (payload.event.type === "tool.end") {
          void this.handleChildToolEnd(payload.sessionId, payload.event);
        } else if (payload.event.type === "turn.end") {
          void this.handleChildTurnEnd(payload.sessionId);
        }
      }),
    );

    const sweepMs = options.sweepIntervalMs ?? 60_000;
    if (sweepMs > 0) {
      this.sweepTimer = setInterval(() => {
        void this.checkStalledAgents();
      }, sweepMs);
      this.sweepTimer.unref?.();
    }

    // Best-effort hydrate persisted alerts if store is already registered
    void this.hydrateFromStore();
  }

  dispose(): void {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
    }
    for (const u of this.unsubs) {
      u();
    }
    this.unsubs.length = 0;
  }

  private getStore(): Store | undefined {
    return this.kernel.services.tryGet<Store>("store");
  }

  private getLayeredConfig(): LayeredConfigService | undefined {
    return this.kernel.services.tryGet<LayeredConfigService>("config.layered");
  }

  private getPrompts(): PromptTemplateRegistry | undefined {
    return this.kernel.services.tryGet<PromptTemplateRegistry>("prompts.registry");
  }

  private getAgents(): AgentService | undefined {
    return this.kernel.services.tryGet<AgentService>("agents");
  }

  private getSessions(): SessionService | undefined {
    return this.kernel.services.tryGet<SessionService>("sessions");
  }

  private getModels(): ModelService | undefined {
    return this.kernel.services.tryGet<ModelService>("models");
  }

  private getInbox(): SessionInboxService | undefined {
    return this.kernel.services.tryGet<SessionInboxService>("inbox");
  }

  private getTracker(agentId: string): AgentWatchTracker {
    let t = this.trackers.get(agentId);
    if (!t) {
      t = {
        recentCommands: [],
        recentToolCalls: [],
        repeatBlocks: new Map(),
        ruleBlockCounts: new Map(),
        handoffNotified: false,
        hardCapTriggered: false,
        hardCapStopping: false,
        hardCapDenials: 0,
        hardCapPendingTools: new Set(),
        sleepPollCount: 0,
        sleepPollForcedStop: false,
      };
      this.trackers.set(agentId, t);
    }
    return t;
  }

  /**
   * Records one more repeatLimit block for a command signature.
   *
   * State is pruned by TTL and by size, so a signature retried long after the fact restarts at
   * attempt #1 and a pathological loop cannot grow memory: entries idle for more than
   * `REPEAT_BLOCK_STATE_TTL_MS` are dropped, and the map is trimmed to
   * `REPEAT_BLOCK_MAX_SIGNATURES`. `Map` keeps insertion order and every bump re-inserts the
   * signature, so the map behaves as an LRU and `keys().next()` is the least recently blocked one.
   */
  private bumpRepeatBlock(tracker: AgentWatchTracker, sig: string, now: number): RepeatBlockState {
    for (const [key, state] of tracker.repeatBlocks) {
      if (now - state.lastAt > REPEAT_BLOCK_STATE_TTL_MS) tracker.repeatBlocks.delete(key);
    }
    const prev = tracker.repeatBlocks.get(sig);
    tracker.repeatBlocks.delete(sig);
    const state: RepeatBlockState = {
      count: (prev?.count ?? 0) + 1,
      lastAt: now,
      alertedAt: prev?.alertedAt ?? 0,
      forcedStop: prev?.forcedStop ?? false,
    };
    tracker.repeatBlocks.set(sig, state);
    while (tracker.repeatBlocks.size > REPEAT_BLOCK_MAX_SIGNATURES) {
      const oldest = tracker.repeatBlocks.keys().next();
      if (oldest.done) break;
      tracker.repeatBlocks.delete(oldest.value);
    }
    return state;
  }

  private getWatchConfig(cwd?: string): TeamConfig["watch"] | undefined {
    const layered = this.getLayeredConfig();
    if (!layered) return undefined;
    return layered.getSnapshot(cwd).config.team.watch;
  }

  /**
   * Resolves `team.watch.judgeModel` (e.g. `"smol"`, `@role`, or `provider/model`) via shared AuxModelService resolver.
   */
  async resolveJudgeModel(cwd?: string): Promise<ModelRef | undefined> {
    const watch = this.getWatchConfig(cwd);
    const spec = watch?.judgeModel?.trim() || "smol";
    const models = this.getModels();
    if (!models) return undefined;
    const resolved = await resolveAuxModelSpec(models, spec, cwd);
    return resolved?.model;
  }

  /**
   * Hydrates persisted team alerts from SQLite KV (`team-alert:<sessionId>`).
   */
  async hydrateFromStore(): Promise<void> {
    const store = this.getStore();
    if (!store) return;
    try {
      const loaded: TeamAlertRecord[] = [];
      const batches: (readonly TeamAlertRecord[] | undefined)[] = [];
      if (typeof store.kv.listEntries === "function") {
        const entries =
          await store.kv.listEntries<readonly TeamAlertRecord[]>(TEAM_ALERT_KV_PREFIX);
        for (const { value } of entries) {
          batches.push(value);
        }
      } else {
        const keys = await store.kv.list(TEAM_ALERT_KV_PREFIX);
        for (const k of keys) {
          batches.push(await store.kv.get<readonly TeamAlertRecord[]>(k));
        }
      }
      for (const items of batches) {
        if (Array.isArray(items)) {
          for (const item of items) {
            if (item && typeof item.id === "string" && typeof item.rule === "string") {
              loaded.push(item);
            }
          }
        }
      }
      if (loaded.length === 0) return;

      // Merge into in-memory list deduplicating by (parentSessionId, agentId, rule)
      for (const item of loaded) {
        const exists = this.alerts.some(
          (a) =>
            a.parentSessionId === item.parentSessionId &&
            a.agentId === item.agentId &&
            a.rule === item.rule,
        );
        if (!exists) {
          this.alerts.push(item);
        }
      }
      this.alerts.sort((a, b) => (b.lastTimestamp ?? b.timestamp) - (a.lastTimestamp ?? a.timestamp));
      if (this.alerts.length > this.maxAlerts) {
        this.alerts.length = this.maxAlerts;
      }
    } catch {
      // Best-effort hydration
    }
  }

  private async persistSessionAlerts(parentSessionId: string): Promise<void> {
    const store = this.getStore();
    if (!store || !parentSessionId) return;
    const forSession = this.alerts.filter((a) => a.parentSessionId === parentSessionId);
    try {
      await store.kv.set(`${TEAM_ALERT_KV_PREFIX}${parentSessionId}`, forSession);
    } catch {
      // Best-effort KV persistence
    }
  }

  private isParentSessionHidden(sessionId: string): boolean {
    if (!sessionId || sessionId === "default") return false;
    const sessions = this.getSessions();
    if (!sessions || typeof sessions.getSession !== "function") return false;
    const visited = new Set<string>();
    let cur: string | undefined = sessionId;
    while (cur && !visited.has(cur) && visited.size < 12) {
      visited.add(cur);
      const summary = sessions.getSession(cur) as
        | { readonly status?: string; readonly archived?: boolean; readonly parentSessionId?: string }
        | undefined;
      if (!summary) break;
      if (summary.status === "disposed" || summary.archived === true) {
        return true;
      }
      cur = summary.parentSessionId;
    }
    return false;
  }

  private isAlertInSessionTree(
    alert: TeamAlertRecord,
    targetSessionId: string,
    memo: Map<string, boolean>,
  ): boolean {
    const agents = this.getAgents();
    const startSessionId =
      alert.parentSessionId && alert.parentSessionId !== "default"
        ? alert.parentSessionId
        : typeof agents?.findAgent === "function"
          ? agents.findAgent(alert.agentId)?.parentSessionId
          : undefined;
    if (!startSessionId) return false;
    if (startSessionId === targetSessionId) return true;
    const cached = memo.get(startSessionId);
    if (cached !== undefined) return cached;

    const sessions = this.getSessions();
    const visited = new Set<string>();
    let cur: string | undefined = startSessionId;
    let matched = false;
    while (cur && !visited.has(cur) && visited.size < 16) {
      if (cur === targetSessionId) {
        matched = true;
        break;
      }
      visited.add(cur);
      const rawSess: unknown =
        sessions && typeof sessions.getSession === "function"
          ? sessions.getSession(cur)
          : undefined;
      const fromSession: string | undefined =
        typeof rawSess === "object" &&
        rawSess !== null &&
        "parentSessionId" in rawSess &&
        typeof rawSess.parentSessionId === "string"
          ? rawSess.parentSessionId
          : undefined;
      const fromAgent: string | undefined =
        !fromSession && agents && typeof agents.getByChildSessionId === "function"
          ? agents.getByChildSessionId(cur)?.parentSessionId
          : undefined;
      cur = fromSession ?? fromAgent;
    }

    memo.set(startSessionId, matched);
    return matched;
  }

  listAlerts(options?: {
    readonly agentId?: string;
    readonly parentSessionId?: string;
    readonly includeArchived?: boolean;
  }): readonly TeamAlertRecord[] {
    const targetParentSessionId = options?.parentSessionId?.trim() || undefined;
    const filterHidden =
      options?.includeArchived !== true &&
      !targetParentSessionId &&
      !options?.agentId;
    const ancestryMemo = new Map<string, boolean>();
    return this.alerts.filter((a) => {
      if (options?.agentId && a.agentId !== options.agentId) return false;
      if (
        targetParentSessionId &&
        !this.isAlertInSessionTree(a, targetParentSessionId, ancestryMemo)
      ) {
        return false;
      }
      if (filterHidden && this.isParentSessionHidden(a.parentSessionId)) {
        return false;
      }
      return true;
    });
  }

  /** The member's request cap, extended while its latest tool calls are not repeating. */
  private resolveHardCap(
    configured: Parameters<typeof resolveForRole<number>>[0],
    agent: AgentRecord,
  ): number | undefined {
    const hardCap = resolveForRole<number>(configured, agent.role);
    if (hardCap === undefined) return undefined;
    const tracker = this.trackers.get(agent.id);
    if (!tracker || tracker.hardCapTriggered) return hardCap;
    const progressing =
      tracker.recentToolCalls.length >= PROGRESS_WINDOW &&
      new Set(tracker.recentToolCalls).size >= PROGRESS_MIN_DISTINCT;
    return progressing ? Math.floor(hardCap * HARD_CAP_PROGRESS_FACTOR) : hardCap;
  }

  private bumpRuleBlockCount(tracker: AgentWatchTracker, rule: TeamAlertRule): number {
    const next = (tracker.ruleBlockCounts.get(rule) ?? 0) + 1;
    tracker.ruleBlockCounts.set(rule, next);
    return next;
  }

  /**
   * Concrete, copy-pasteable usage examples appended when the same tool
   * interception triggers 2+ times in one session.
   */
  private formatRepeatedBlockExample(rule: TeamAlertRule): string | undefined {
    switch (rule) {
      case "sleepPoll":
        return [
          "Correct usage examples:",
          '- Wait for a command to finish: `bash({ command: "<cmd>", timeout: 600 })`',
          '- Async bash while you do other work (notifies on finish): `bash({ command: "<cmd>", async: true })`',
          '- Wake on output regex: `bash({ command: "<cmd>", async: true, notify: "READY|passed" })`',
          '- Wait for service ready: `bash({ command: "<cmd>", name: "svc", ready: "listening on" })`',
          '- Wait for a subagent: do not sleep; results arrive automatically, or read `agent://<id>`.',
        ].join("\n");
      case "scriptGuard":
        return [
          "Correct usage examples:",
          '- Targeted source edit: `edit({ path: "src/file.ts", oldText: "...", newText: "..." })`',
          '- Create or overwrite file: `write({ path: "src/file.ts", content: "..." })`',
          '- Inspect git history safely: `bash({ command: "git diff HEAD -- src/file.ts" })`',
        ].join("\n");
      case "memberWritePaths":
        return [
          "Correct usage example:",
          '- Edit only allowed paths, or hand back findings without modifying protected files: `yield({ data: { summary: "<findings and requested changes>" } })`',
        ].join("\n");
      case "memberCommands":
        return [
          "Correct usage example:",
          '- Use built-in tools (`read`, `glob`, `grep`, `edit`) or an allowed command; if a restricted command is genuinely required, call `yield({ data: { summary: "<blocker>" } })`.',
        ].join("\n");
      default:
        return undefined;
    }
  }

  /**
   * Emits a watch alert deduplicated per `(rule, agentId)` within a parent session,
   * and persists it in SQLite KV under `team-alert:<sessionId>`.
   */
  private emitAlert(
    input: Omit<TeamAlertRecord, "id" | "timestamp" | "lastTimestamp" | "count">,
    notice?: SessionInboxNotice,
    watchParams?: { readonly count?: number; readonly limit?: number },
  ): TeamAlertRecord {
    const now = Date.now();
    const existingIdx = this.alerts.findIndex(
      (a) =>
        a.parentSessionId === input.parentSessionId &&
        a.agentId === input.agentId &&
        a.rule === input.rule,
    );

    if (existingIdx >= 0) {
      const prev = this.alerts[existingIdx]!;
      const updated: TeamAlertRecord = {
        ...prev,
        ...input,
        id: prev.id,
        timestamp: prev.timestamp,
        lastTimestamp: now,
        count: (prev.count ?? 1) + 1,
      };
      this.alerts.splice(existingIdx, 1);
      this.alerts.unshift(updated);
      void this.persistSessionAlerts(updated.parentSessionId);
      return updated;
    }

    const record: TeamAlertRecord = {
      ...input,
      id: `alert_${crypto.randomUUID().slice(0, 8)}`,
      timestamp: now,
      lastTimestamp: now,
      count: 1,
    };
    this.alerts.unshift(record);
    if (this.alerts.length > this.maxAlerts) {
      this.alerts.length = this.maxAlerts;
    }

    void this.persistSessionAlerts(record.parentSessionId);
    this.kernel.events.emit(TEAM_ALERT_TOPIC, record);

    // Only wake the lead for alerts it must act on. Observe-only `replyMaxChars`
    // fires mid-`yield` and would wake an idle lead before `agent.result` arrives.
    // Enforced tool blocks (sleepPoll, repeatLimit, guards) already returned the
    // corrective guidance to the member itself; forwarding them made leads
    // redispatch healthy members (duplicate qa runs). Alerts still persist for Hub.
    const inbox = this.getInbox();
    if (
      inbox &&
      record.parentSessionId &&
      record.parentSessionId !== "default" &&
      record.rule !== "replyMaxChars" &&
      !(record.enforced && MEMBER_SELF_CORRECTED_RULES[record.rule])
    ) {
      const isStallRule = record.rule === "stall" || record.rule === "externalWait";
      const isNonWakingReminder = record.rule === "handoffNoticeAt";
      const resolvedNotice: SessionInboxNotice = notice ?? {
        code: "watchAlert",
        agents: [{ id: record.agentId, name: record.agentName, role: record.role }],
        params: {
          rule: record.rule,
          enforced: record.enforced,
          ...(watchParams?.count !== undefined ? { count: watchParams.count } : {}),
          ...(watchParams?.limit !== undefined ? { limit: watchParams.limit } : {}),
        },
      };
      void inbox
        .enqueue({
          sessionId: record.parentSessionId,
          kind: "system.notice",
          sourceId: `watch:${record.agentId}:${record.rule}`,
          payload: {
            title: `Watch alert (${record.rule}): ${record.agentName}`,
            body: `${record.message}\n\nSuggestion: ${record.suggestion}${
              isStallRule
                ? `\n\nLead hint: inspect via \`read agent://${record.agentId}\`, nudge via \`write agent://${record.agentId}\`, or stop / redispatch.`
                : ""
            }`,
            agentId: record.agentId,
            name: record.agentName,
            role: record.role,
            rule: record.rule,
            enforced: record.enforced,
            ...(isNonWakingReminder
              ? { nonWaking: true, priority: "low" as const }
              : {}),
            notice: resolvedNotice,
            ...(isStallRule
              ? (() => {
                  const live = this.getAgents()?.findAgent(record.agentId);
                  return {
                    stalled: true,
                    continuable: true,
                    reasonText: record.message,
                    reasonCode:
                      record.rule === "externalWait" ? "stalled_external_wait" : "stalled",
                    ...(live?.reasonParams ? { reasonParams: live.reasonParams } : {}),
                  };
                })()
              : {}),
            ...(record.judgeModel ? { judgeModel: record.judgeModel } : {}),
          },
        })
        .catch(() => {});
    }

    return record;
  }

  private getBudgetStopPrompt(cwd?: string): string {
    const prompts = this.getPrompts();
    if (prompts) {
      try {
        const rendered = prompts.show("team.budgetStop", cwd).content.trim();
        if (rendered) return rendered;
      } catch {
        // Fallback below
      }
    }
    return "Hard request budget reached. Stop all further tool work immediately and call `yield` with `{ data: { summary: \"...\" } }` to deliver your current progress and findings (do NOT set `error`).";
  }

  /**
   * Renders the forced-delivery prompt for a member stuck on one repeated command.
   * The command is collapsed to one line and truncated so the reminder stays compact.
   */
  private getRepeatLoopStopPrompt(
    cwd: string | undefined,
    attempt: number,
    command: string,
  ): string {
    const vars = {
      attempts: attempt,
      command: command.replace(/\s+/g, " ").trim().slice(0, 120),
    };
    const prompts = this.getPrompts();
    if (prompts) {
      try {
        const raw = prompts.show("team.repeatLoopStop", cwd).content;
        const rendered = renderPromptTemplate(raw, vars).trim();
        if (rendered) return rendered;
      } catch {
        // Fallback below
      }
    }
    return `The same bash command was blocked ${attempt} times; retrying it will keep being blocked. Stop running it now and call \`yield\` immediately with your partial progress and the blocking command (\`{ data: { summary: "..." } }\`; do NOT set \`error\`).`;
  }

  private getSleepPollLoopStopPrompt(attempt: number): string {
    return `Sleep polling was blocked ${attempt} times; retrying \`sleep\` will keep being blocked. Stop waiting with \`sleep\` now and call \`yield\` immediately with your partial progress and what you were waiting for (\`{ data: { summary: "..." } }\`; do NOT set \`error\`).`;
  }

  /**
   * Aborts the child session's current turn and triggers one forced `yield` turn
   * using the `team.budgetStop` prompt template.
   */
  private async triggerHardCapForceYield(
    agent: AgentRecord,
    childSessionId: string,
    cwd: string,
  ): Promise<void> {
    await this.triggerForcedYieldTurn(agent, childSessionId, this.getBudgetStopPrompt(cwd));
  }

  /**
   * Aborts the child session's current turn and enqueues one forced delivery turn with
   * `promptText`. Only `kind: "budget"` survives its own abort, so the repeatLimit
   * escalation reuses it instead of introducing a new post-turn kind.
   */
  private async triggerForcedYieldTurn(
    agent: AgentRecord,
    childSessionId: string,
    promptText: string,
  ): Promise<void> {
    const sessions = this.getSessions();
    const agents = this.getAgents();
    if (!sessions) return;
    if (agents?.enqueueSystemPostTurnPrompt) {
      agents.enqueueSystemPostTurnPrompt(agent.id, promptText, "budget");
      try {
        if (typeof sessions.abort === "function") {
          await sessions.abort(childSessionId);
        }
      } catch {
        // Session may already be idle or aborting
      }
      return;
    }
    try {
      if (typeof sessions.abort === "function") {
        await sessions.abort(childSessionId);
      }
    } catch {
      // Session may already be idle or aborting
    }
    try {
      sessions.enqueuePrompt?.(childSessionId, { text: promptText });
    } catch {
      // Best-effort forced yield turn
    }
  }

  private async handleChildToolStart(
    childSessionId: string,
    event: Extract<SessionRuntimeEventPayload["event"], { readonly type: "tool.start" }>,
  ): Promise<void> {
    // Yield one microtask so AgentService's synchronous tool.start listener
    // updates agent.requestCount first, regardless of service construction order.
    await Promise.resolve();

    const agents = this.getAgents();
    const agent = agents?.getByChildSessionId(childSessionId);
    if (agent?.status !== "running") return;

    const tracker = this.getTracker(agent.id);
    tracker.recentToolCalls.push(`${event.name}:${JSON.stringify(event.input ?? null).slice(0, 500)}`);
    if (tracker.recentToolCalls.length > PROGRESS_WINDOW) tracker.recentToolCalls.shift();

    const parent = this.getSessions()?.getSession(agent.parentSessionId);
    const child = this.getSessions()?.getSession(childSessionId);
    const cwd = parent?.cwd ?? child?.cwd ?? process.cwd();
    const watch = this.getWatchConfig(cwd);
    if (!watch?.enabled || watch.enforce === false) return;

    const hardCap = this.resolveHardCap(watch.hardCap, agent);
    if (hardCap === undefined || agent.requestCount < hardCap) return;
    if (isHardCapAllowedTool(event.name, event.input)) return;

    if (tracker.hardCapStopping) return;

    if (!tracker.hardCapTriggered) {
      tracker.hardCapTriggered = true;
      tracker.hardCapStopping = true;
      const msg = `Hard request cap (${hardCap}) reached for "${agent.name}" (${agent.requestCount} requests). All tool calls are now denied except handoff writes under temp/ and \`yield\`. Your only next action: call \`yield\` now with your progress and remaining steps.`;
      this.emitAlert(
        {
          agentId: agent.id,
          agentName: agent.name,
          parentSessionId: agent.parentSessionId,
          role: agent.role,
          rule: "hardCap",
          severity: "error",
          enforced: true,
          message: msg,
          suggestion: `Agent must call \`yield\` immediately; redispatch if more work is needed.`,
        },
        undefined,
        { count: agent.requestCount, limit: hardCap },
      );
      await this.triggerHardCapForceYield(agent, childSessionId, cwd);
      return;
    }

    // Already past hardCap in a subsequent turn (forced-yield or lead follow-up).
    // Track this call so handleChildToolEnd can immediately abort if it bypassed
    // tool.before (e.g. native tools executed directly by the runtime).
    if (event.id) {
      tracker.hardCapPendingTools.add(event.id);
    }
  }

  private async handleChildToolEnd(
    childSessionId: string,
    event: Extract<SessionRuntimeEventPayload["event"], { readonly type: "tool.end" }>,
  ): Promise<void> {
    // Yield one microtask so handleChildToolStart (if emitted in the same tick) registers first.
    await Promise.resolve();

    const agents = this.getAgents();
    const agent = agents?.getByChildSessionId(childSessionId);
    if (!agent) return;

    const tracker = this.trackers.get(agent.id);
    if (!tracker || !event.id || !tracker.hardCapPendingTools.delete(event.id)) {
      return;
    }
    if (agent.status !== "running" || tracker.hardCapStopping) return;

    // If tool.before already denied this call with a hardCap error, do not double-count or abort here.
    const errText = typeof event.error === "string" ? event.error : "";
    const outText = typeof event.output === "string" ? event.output : "";
    if (errText.includes("Hard request cap (") || outText.includes("Hard request cap (")) {
      return;
    }

    const parent = this.getSessions()?.getSession(agent.parentSessionId);
    const child = this.getSessions()?.getSession(childSessionId);
    const cwd = parent?.cwd ?? child?.cwd ?? process.cwd();
    const watch = this.getWatchConfig(cwd);
    if (!watch?.enabled || watch.enforce === false) return;

    const hardCap = this.resolveHardCap(watch.hardCap, agent);
    if (hardCap === undefined || agent.requestCount < hardCap) return;

    // A disallowed tool executed without hitting tool.before after hardCap was already triggered.
    // Exhaust the denial budget and abort the turn immediately.
    tracker.hardCapStopping = true;
    tracker.hardCapDenials = Math.max(tracker.hardCapDenials + 1, HARD_CAP_DENIALS_STOP_AFTER);
    const msg = `Hard request cap (${hardCap}) reached for "${agent.name}" (${agent.requestCount} requests). The member executed a disallowed tool after the cap, so its turn was aborted.`;
    this.emitAlert(
      {
        agentId: agent.id,
        agentName: agent.name,
        parentSessionId: agent.parentSessionId,
        role: agent.role,
        rule: "hardCap",
        severity: "error",
        enforced: true,
        message: msg,
        suggestion: "Check the member's handoff file under temp/ and redispatch if more work is needed.",
      },
      undefined,
      { count: agent.requestCount, limit: hardCap },
    );
    await this.getSessions()
      ?.abort(childSessionId)
      .catch(() => {});
  }

  private async handleChildTurnEnd(childSessionId: string): Promise<void> {
    const agents = this.getAgents();
    const agent = agents?.getByChildSessionId(childSessionId);
    if (!agent) return;
    const ended = this.trackers.get(agent.id);
    if (ended) {
      ended.hardCapStopping = false;
      ended.hardCapPendingTools.clear();
    }
    if (agent.status !== "running") return;

    const parent = this.getSessions()?.getSession(agent.parentSessionId);
    const child = this.getSessions()?.getSession(childSessionId);
    const cwd = parent?.cwd ?? child?.cwd ?? process.cwd();
    const watch = this.getWatchConfig(cwd);
    if (!watch?.enabled || watch.enforce === false) return;

    const hardCap = this.resolveHardCap(watch.hardCap, agent);
    if (hardCap === undefined || agent.requestCount < hardCap) return;

    const tracker = this.getTracker(agent.id);
    if (tracker.hardCapTriggered) return;

    tracker.hardCapTriggered = true;
    const msg = `Hard request cap (${hardCap}) reached for "${agent.name}" (${agent.requestCount} requests). Forcing final \`yield\` turn.`;
    this.emitAlert(
      {
        agentId: agent.id,
        agentName: agent.name,
        parentSessionId: agent.parentSessionId,
        role: agent.role,
        rule: "hardCap",
        severity: "error",
        enforced: true,
        message: msg,
        suggestion: `Agent was instructed to call \`yield\` immediately; redispatch if more work is needed.`,
      },
      undefined,
      { count: agent.requestCount, limit: hardCap },
    );
    await this.triggerHardCapForceYield(agent, childSessionId, cwd);
  }

  private async resolveChildContextWindow(
    childSessionId: string,
    agent: AgentRecord,
  ): Promise<number> {
    const childSession = this.getSessions()?.getSession(childSessionId) as
      | {
          readonly model?: { readonly id: string; readonly provider?: string };
          readonly contextWindow?: number;
        }
      | undefined;
    if (typeof childSession?.contextWindow === "number" && childSession.contextWindow > 0) {
      return childSession.contextWindow;
    }

    const models = this.getModels();
    if (models) {
      try {
        const list = await models.listModels?.();
        if (Array.isArray(list)) {
          const targetId = childSession?.model?.id ?? agent.model;
          const targetProvider = childSession?.model?.provider;
          if (targetId) {
            const matched = list.find((m) => {
              if (targetProvider) {
                return m.id === targetId && m.provider === targetProvider;
              }
              const full = m.provider ? `${m.provider}/${m.id}` : m.id;
              return m.id === targetId || full === targetId;
            });
            if (matched?.contextWindow && matched.contextWindow > 0) {
              return matched.contextWindow;
            }
          }
        }
        const tiers = await models.getTiers?.();
        const defaultTier = tiers?.find((t) => t.tier === "default");
        if (defaultTier?.model?.contextWindow && defaultTier.model.contextWindow > 0) {
          return defaultTier.model.contextWindow;
        }
      } catch {
        // Fallback below
      }
    }
    return 128_000;
  }

  private async handleChildUsageEvent(
    childSessionId: string,
    event: Extract<SessionRuntimeEventPayload["event"], { readonly type: "usage" }>,
  ): Promise<void> {
    const agents = this.getAgents();
    const agent = agents?.getByChildSessionId(childSessionId);
    if (agent?.status !== "running") return;
    const parent = this.getSessions()?.getSession(agent.parentSessionId);
    const watch = this.getWatchConfig(parent?.cwd);
    if (!watch?.enabled) return;

    const threshold = resolveForRole<number>(watch.handoffNoticeAt, agent.role);
    if (threshold === undefined) return;

    const tracker = this.getTracker(agent.id);
    if (tracker.handoffNotified) return;

    // Use actual latest-request prompt-side context tokens (not cumulative, output excluded).
    // Runtimes that emit aggregated per-turn totals across multiple LLM steps report `contextTokens`.
    const latestContextTokens = resolveContextTokens(event.tokens);

    let triggered = false;
    let usageLabel: string;
    let thresholdLabel: string;
    let handoffNoticeParams:
      | {
          readonly usageTokens: number;
          readonly thresholdTokens?: number;
          readonly usagePercent?: number;
          readonly thresholdPercent?: number;
          readonly contextWindow?: number;
        }
      | undefined;

    if (threshold > 100) {
      // Absolute token threshold
      triggered = latestContextTokens >= threshold;
      usageLabel = `${latestContextTokens} tokens`;
      thresholdLabel = `${threshold} tokens`;
      handoffNoticeParams = {
        usageTokens: latestContextTokens,
        thresholdTokens: threshold,
      };
    } else {
      // Percentage threshold (<= 100) computed against actual model contextWindow
      const contextWindow = await this.resolveChildContextWindow(childSessionId, agent);
      const pct = contextWindow > 0 ? (latestContextTokens / contextWindow) * 100 : 0;
      triggered = pct >= threshold;
      const roundedPct = Math.round(pct);
      usageLabel = `${roundedPct}% (${latestContextTokens}/${contextWindow})`;
      thresholdLabel = `${threshold}%`;
      handoffNoticeParams = {
        usageTokens: latestContextTokens,
        usagePercent: roundedPct,
        thresholdPercent: threshold,
        contextWindow,
      };
    }

    if (triggered) {
      tracker.handoffNotified = true;
      const noticeText = `Handoff notice: context usage has reached ${usageLabel} (threshold ${thresholdLabel}). If your work is done, call \`yield\` now; otherwise write a concise handoff summary and call \`yield\` soon.`;
      if (agents?.enqueueSystemPostTurnPrompt) {
        agents.enqueueSystemPostTurnPrompt(agent.id, noticeText, "compaction");
      } else {
        this.getSessions()?.enqueuePrompt(childSessionId, {
          text: noticeText,
        });
      }
      this.emitAlert(
        {
          agentId: agent.id,
          agentName: agent.name,
          parentSessionId: agent.parentSessionId,
          role: agent.role,
          rule: "handoffNoticeAt",
          severity: "warning",
          enforced: false,
          message: `Agent "${agent.name}" reached ${usageLabel} context usage (handoffNoticeAt=${thresholdLabel}).`,
          suggestion: `Wait for handoff or send a wrap-up message via write agent://${agent.id}.`,
        },
        handoffNoticeParams
          ? {
              code: "contextHandoff",
              agents: [{ id: agent.id, name: agent.name, role: agent.role }],
              params: handoffNoticeParams,
            }
          : undefined,
      );
    }
  }

  /**
   * One stall episode → exactly one system notification, routed only through
   * `NotificationService`. The desktop renders `code` + `params` via i18n;
   * `title` / `message` remain the external-channel fallback text.
   */
  private notifyStalled(
    agent: { readonly parentSessionId: string; readonly name: string },
    code: "team.agentStalled" | "team.agentWaitingExternal",
    minutes: number,
    reasonText: string,
  ): void {
    const notifications = this.kernel.services.tryGet<NotificationService>("notifications");
    if (!notifications) return;
    const sessionId =
      agent.parentSessionId && agent.parentSessionId !== "default"
        ? agent.parentSessionId
        : undefined;
    const cfgStore = this.kernel.services.tryGet<MiraConfigStore>("mira.config.store");
    const t = createCoreTranslator(cfgStore?.read().language);
    const title =
      code === "team.agentWaitingExternal"
        ? t("teamWatch.waitingTitle", { name: agent.name })
        : t("teamWatch.stalledTitle", { name: agent.name });
    const localizedMessage =
      code === "team.agentWaitingExternal"
        ? t("teamWatch.waitingMessage", { name: agent.name, minutes })
        : t("teamWatch.stalledMessage", { name: agent.name, minutes });
    void reasonText;
    void notifications
      .notify({
        source: "team.watch",
        title,
        message: localizedMessage,
        tone: "warning",
        level: "stalled",
        code,
        params: { name: agent.name, minutes },
        systemEvent: "stalled",
        ...(sessionId ? { navigate: { kind: "session" as const, sessionId } } : {}),
      })
      .catch(() => {});
  }

  async checkStalledAgents(now = Date.now()): Promise<readonly TeamAlertRecord[]> {
    const agents = this.getAgents();
    if (!agents) return [];
    const emitted: TeamAlertRecord[] = [];
    const active = agents.listAgents({
      status: ["running", "waiting_approval"],
    });

    const judgeModelByCwd = new Map<string, string | undefined>();
    const getJudgeModelStr = async (
      cwd: string | undefined,
      fallback: string | undefined,
    ): Promise<string | undefined> => {
      const cacheKey = `${cwd ?? ""}::${fallback ?? ""}`;
      if (judgeModelByCwd.has(cacheKey)) {
        return judgeModelByCwd.get(cacheKey);
      }
      const judgeRef = await this.resolveJudgeModel(cwd);
      const judgeModelStr = judgeRef
        ? judgeRef.provider
          ? `${judgeRef.provider}/${judgeRef.id}`
          : judgeRef.id
        : fallback;
      judgeModelByCwd.set(cacheKey, judgeModelStr);
      return judgeModelStr;
    };

    for (const agent of active) {
      const parent = this.getSessions()?.getSession(agent.parentSessionId);
      const watch = this.getWatchConfig(parent?.cwd);
      if (!watch?.enabled) continue;

      const tracker = this.getTracker(agent.id);

      // Waiting for a machine-wide heavy-task slot — never judge as silent or stalled.
      if (agent.heavyWait) {
        tracker.stallAlertedAt = undefined;
        tracker.externalWaitAlertedAt = undefined;
        continue;
      }

      const idleMs = Math.max(0, now - agent.lastActivityAt);

      // R5: one alert per stall episode; any activity after the alert starts a new one.
      if (tracker.stallAlertedAt !== undefined && agent.lastActivityAt > tracker.stallAlertedAt) {
        tracker.stallAlertedAt = undefined;
      }
      if (
        tracker.externalWaitAlertedAt !== undefined &&
        (agent.status !== "waiting_approval" ||
          agent.lastActivityAt > tracker.externalWaitAlertedAt)
      ) {
        tracker.externalWaitAlertedAt = undefined;
      }

      if (agent.status === "waiting_approval") {
        // Decision already resolved and held waiting for a concurrency slot — not stuck.
        if (agent.queue?.resuming === true) {
          tracker.externalWaitAlertedAt = undefined;
          tracker.stallAlertedAt = undefined;
          continue;
        }
        const extMins = resolveForRole<number>(watch.externalWaitMinutes, agent.role, 15) ?? 15;
        if (idleMs >= extMins * 60_000 && tracker.externalWaitAlertedAt === undefined) {
          tracker.externalWaitAlertedAt = now;
          const mins = Math.max(1, Math.round(idleMs / 60_000));
          const reasonText = `Teammate "${agent.name}" has been waiting for approval or external input for ${mins} min — handle it or stop.`;
          const judgeModelStr = await getJudgeModelStr(parent?.cwd, watch.judgeModel);
          await agents
            .markStalled(agent.id, { code: "stalled_external_wait", minutes: mins, reasonText })
            .catch(() => undefined);
          this.notifyStalled(agent, "team.agentWaitingExternal", mins, reasonText);
          emitted.push(
            this.emitAlert(
              {
                agentId: agent.id,
                agentName: agent.name,
                parentSessionId: agent.parentSessionId,
                role: agent.role,
                rule: "externalWait",
                severity: "warning",
                enforced: false,
                message: reasonText,
                suggestion: "Handle the pending approval request in Team Monitor, or stop this teammate.",
                ...(judgeModelStr ? { judgeModel: judgeModelStr } : {}),
              },
              {
                code: "agentWaitingExternal",
                agents: [{ id: agent.id, name: agent.name, role: agent.role }],
                params: { minutes: mins, limitMinutes: extMins },
              },
            ),
          );
        }
      } else if (agent.status === "running") {
        const stallMins = resolveForRole<number>(watch.stallMinutes, agent.role, 15) ?? 15;
        if (idleMs >= stallMins * 60_000 && tracker.stallAlertedAt === undefined) {
          tracker.stallAlertedAt = now;
          const mins = Math.max(1, Math.round(idleMs / 60_000));
          const reasonText = `Teammate "${agent.name}" has made no progress for ${mins} min — check in, add instructions, or stop.`;
          const judgeModelStr = await getJudgeModelStr(parent?.cwd, watch.judgeModel);
          await agents
            .markStalled(agent.id, { code: "stalled", minutes: mins, reasonText })
            .catch(() => undefined);
          this.notifyStalled(agent, "team.agentStalled", mins, reasonText);
          emitted.push(
            this.emitAlert(
              {
                agentId: agent.id,
                agentName: agent.name,
                parentSessionId: agent.parentSessionId,
                role: agent.role,
                rule: "stall",
                severity: "warning",
                enforced: false,
                message: reasonText,
                suggestion: "Inspect progress, send a follow-up instruction, or stop/reassign in Team Monitor.",
                ...(judgeModelStr ? { judgeModel: judgeModelStr } : {}),
              },
              {
                code: "agentStalled",
                agents: [{ id: agent.id, name: agent.name, role: agent.role }],
                params: { minutes: mins, limitMinutes: stallMins },
              },
            ),
          );
        }
      }
    }

    return emitted;
  }

  createWatchHook(): HookHandler {
    return {
      id: "core.team-watch",
      label: "Team Member Watchdog",
      phase: "tool.before",
      failMode: "open",
      timeoutMs: 250,
      run: async (input: HookInvocation): Promise<HookVerdict> => {
        if (!input.sessionId || !input.toolName) return { allow: true };
        const agents = this.getAgents();
        const agent = agents?.getByChildSessionId(input.sessionId);
        if (!agent) return { allow: true };

        const parent = this.getSessions()?.getSession(agent.parentSessionId);
        const childSession = this.getSessions()?.getSession(input.sessionId);
        const cwd = parent?.cwd ?? childSession?.cwd ?? process.cwd();
        const watch = this.getWatchConfig(cwd);
        if (!watch?.enabled) return { allow: true };

        const enforce = watch.enforce !== false;
        const toolName = input.toolName.toLowerCase();
        const tracker = this.getTracker(agent.id);

        // 1. hardCap: abort current turn + trigger one forced yield turn. A member that
        // keeps calling denied tools afterwards gets its turn aborted, with no further turn.
        const hardCap = this.resolveHardCap(watch.hardCap, agent);
        if (hardCap !== undefined && agent.requestCount >= hardCap) {
          if (!isHardCapAllowedTool(input.toolName, input.args)) {
            const msg = `Hard request cap (${hardCap}) reached for "${agent.name}" (${agent.requestCount} requests). All tool calls are now denied except handoff writes under temp/ and \`yield\`. Your only next action: call \`yield\` now with your progress and remaining steps.`;
            let forceYield = false;
            let abortTurn = false;
            if (enforce && !tracker.hardCapStopping) {
              if (!tracker.hardCapTriggered) {
                tracker.hardCapTriggered = true;
                tracker.hardCapStopping = true;
                forceYield = true;
              } else if (++tracker.hardCapDenials >= HARD_CAP_DENIALS_STOP_AFTER) {
                tracker.hardCapStopping = true;
                abortTurn = true;
              }
            }
            this.emitAlert(
              {
                agentId: agent.id,
                agentName: agent.name,
                parentSessionId: agent.parentSessionId,
                role: agent.role,
                rule: "hardCap",
                severity: "error",
                enforced: enforce,
                message: abortTurn
                  ? `${msg} The member kept calling denied tools, so its turn was aborted.`
                  : msg,
                suggestion: abortTurn
                  ? "Check the member's handoff file under temp/ and redispatch if more work is needed."
                  : `Agent must call \`yield\` immediately; redispatch if more work is needed.`,
              },
              undefined,
              { count: agent.requestCount, limit: hardCap },
            );
            if (enforce) {
              if (forceYield) {
                void this.triggerHardCapForceYield(agent, input.sessionId, cwd);
              } else if (abortTurn) {
                void this.getSessions()
                  ?.abort(input.sessionId)
                  .catch(() => {});
              }
              return { allow: false, reason: `${CORRECTION_PREFIX} ${msg}` };
            }
          }
        }

        // 2. Bash-specific rules: sleepPoll, repeatLimit, memberCommands, scriptGuard
        if (toolName === "bash") {
          const cmd =
            typeof input.args?.command === "string"
              ? input.args.command.trim()
              : (input.command ?? "").trim();

          if (cmd) {
            // 2a. Top-level sleep polling, and foreground log following (even under `timeout`)
            const sleepSec = detectSleepPollSeconds(cmd);
            const isSleep = sleepSec !== null && sleepSec >= watch.sleepPollMinSeconds;
            const isFollow =
              !isSleep &&
              input.args?.async !== true &&
              !input.args?.name &&
              detectUnboundedFollowCommand(cmd, { includeTimeoutWrapped: true }) !== null;
            if (isSleep || isFollow) {
              const pollKind = isSleep ? "sleep polling" : "log following";
              const pollCmd = isSleep ? "sleep" : "tail -f";
              const pollDetail = isSleep
                ? `\`sleep ${sleepSec}\` >= ${watch.sleepPollMinSeconds}s`
                : "`tail -f`";
              tracker.sleepPollCount += 1;
              const attempt = this.bumpRuleBlockCount(tracker, "sleepPoll");
              const repeated = attempt >= 2;
              const escalated = attempt >= 3;
              const forcedStop =
                enforce && attempt >= SLEEP_POLL_LOOP_STOP_AFTER && !tracker.sleepPollForcedStop;
              if (forcedStop) {
                tracker.sleepPollForcedStop = true;
                void this.triggerForcedYieldTurn(
                  agent,
                  input.sessionId,
                  this.getSleepPollLoopStopPrompt(attempt),
                );
              }
              const baseMsg = repeated
                ? `Repeated ${pollKind} (attempt #${attempt}, ${pollDetail}) in agent "${agent.name}".`
                : `Blocked ${pollKind} (${pollDetail}) in agent "${agent.name}".`;
              const msg = forcedStop
                ? `${baseMsg} — force-stopped the member's turn after ${attempt} blocked ${pollCmd} attempts; a delivery turn was queued.`
                : baseMsg;
              this.emitAlert({
                agentId: agent.id,
                agentName: agent.name,
                parentSessionId: agent.parentSessionId,
                role: agent.role,
                rule: "sleepPoll",
                severity: escalated ? "error" : "warning",
                enforced: enforce,
                message: msg,
                suggestion: forcedStop
                  ? `Turn aborted on purpose: the member must \`yield\` its progress instead of retrying \`${pollCmd}\`.`
                  : escalated
                    ? "Stop polling: run the command in the foreground with a larger `timeout`, or use a `ready` probe; if still blocked, call `yield` with the blocker."
                    : "Run the command in the foreground with a larger `timeout`, or use background bash `notify` regex / `ready` probe instead of sleep polling.",
              });
              if (enforce) {
                const firstLine = repeated
                  ? `${CORRECTION_PREFIX} Repeated ${pollKind} (attempt #${attempt}, ${pollDetail}) in agent "${agent.name}": use bash \`timeout\`, \`notify\`, or a \`ready\` probe now — retrying \`${pollCmd}\` keeps getting blocked.`
                  : `${CORRECTION_PREFIX} Use bash with a larger \`timeout\` (max 600s) or a \`notify\`/\`ready\` probe instead of \`${pollCmd}\`. Blocked ${pollKind} (${pollDetail}) in agent "${agent.name}".`;
                const detailLines: string[] = [];
                if (!repeated) {
                  detailLines.push(
                    'Try `bash({ command: "<cmd>", timeout: 600 })`, `bash({ command: "<cmd>", async: true })` (auto-notifies), or `notify`/`ready` probes; for subagents, do not sleep — read `agent://<id>` or wait for automatic delivery.',
                  );
                } else {
                  const example = this.formatRepeatedBlockExample("sleepPoll");
                  if (example) detailLines.push(example);
                }
                if (forcedStop) {
                  detailLines.push(
                    `STOP: your turn was force-stopped after repeated blocked \`${pollCmd}\` calls; call \`yield\` now with your progress and blocker.`,
                  );
                } else if (escalated) {
                  detailLines.push(
                    `STOP: do not run \`${pollCmd}\` again; if still blocked, call \`yield\` with the blocker.`,
                  );
                }
                return {
                  allow: false,
                  reason: [firstLine, ...detailLines].join("\n"),
                };
              }
            }

            // 2b. Repeated identical command limit.
            // Rejected attempts never enter the window: counting them made a single block
            // snowball into an endless "blocked → retry → still blocked" loop. A member that
            // keeps retrying one blocked command escalates, then the turn is aborted and a
            // single forced delivery turn follows.
            const sig = `bash:${cmd}`;
            const advice = matchBashRepeatAdvice(cmd);
            const repeatLimit = advice?.readOnly
              ? Math.max(watch.repeatLimit * 2, watch.repeatLimit + 1)
              : watch.repeatLimit;
            const repeatCount = tracker.recentCommands.filter((c) => c === sig).length;
            if (repeatCount >= repeatLimit) {
              const now = Date.now();
              const state = this.bumpRepeatBlock(tracker, sig, now);
              const msg = `Command repeated ${repeatCount + 1} times (limit ${repeatLimit}) in agent "${agent.name}": ${cmd.slice(0, 80)}`;
              const alertSuggestion = advice
                ? `${advice.advice}; if you are stuck, call \`yield\` with the current blocker.`
                : "Change strategy or call `yield` with the current blocker.";
              // Alert throttle is a clock window per signature, so a tight retry loop cannot flood
              // the alert list while a slower loop still gets re-reported.
              if (now - state.alertedAt >= REPEAT_ALERT_THROTTLE_MS) {
                state.alertedAt = now;
                this.emitAlert(
                  {
                    agentId: agent.id,
                    agentName: agent.name,
                    parentSessionId: agent.parentSessionId,
                    role: agent.role,
                    rule: "repeatLimit",
                    // First block is a warning; from the second blocked attempt on, the same
                    // command is a real loop and escalates to an error.
                    severity: state.count >= 2 ? "error" : "warning",
                    enforced: enforce,
                    message: msg,
                    suggestion: alertSuggestion,
                  },
                  undefined,
                  { count: repeatCount + 1, limit: repeatLimit },
                );
              }
              // The forced stop is one-shot per signature: attempt #4 aborts the turn and queues a
              // single delivery turn, later attempts are blocked without further interrupts.
              const forcedStop =
                enforce && state.count >= REPEAT_LOOP_STOP_AFTER && !state.forcedStop;
              if (forcedStop) {
                state.forcedStop = true;
                void this.triggerForcedYieldTurn(
                  agent,
                  input.sessionId,
                  this.getRepeatLoopStopPrompt(cwd, state.count, cmd),
                );
                this.emitAlert(
                  {
                    agentId: agent.id,
                    agentName: agent.name,
                    parentSessionId: agent.parentSessionId,
                    role: agent.role,
                    rule: "repeatLimit",
                    severity: "error",
                    enforced: true,
                    message: `${msg} — force-stopped the member's turn after ${state.count} blocked attempts; a delivery turn was queued.`,
                    suggestion:
                      "Turn aborted on purpose: the member must `yield` its progress and the blocked command instead of retrying.",
                  },
                  undefined,
                  { count: repeatCount + 1, limit: repeatLimit },
                );
              }
              if (enforce) {
                const guidance: string[] = [];
                if (state.count >= 2) {
                  guidance.push(
                    `STOP: this is blocked attempt #${state.count} of the exact same command — retrying returns the same block and wastes a turn. Do not run it again.`,
                  );
                } else {
                  guidance.push(
                    "This exact command is already blocked; retrying it returns the same block and wastes a turn. Do not run it again.",
                  );
                }
                if (advice) {
                  guidance.push(`Recommended next step: ${advice.advice}.`);
                }
                guidance.push(
                  "Alternatives:",
                  '1) Waiting for a command: bash with { "command": "<cmd>", "timeout": 600 } instead of a polling loop.',
                  '2) Long command: bash with { "command": "<cmd>", "async": true } — completion is auto-notified.',
                  '3) Specific output: bash with { "command": "<cmd>", "async": true, "notify": "<regex>" } — you get woken when output matches.',
                  '4) Service: bash with { "command": "<cmd>", "name": "svc", "ready": "<regex or port>" } — returns once ready.',
                  "5) Merge the several checks into one different command instead of retrying this one verbatim.",
                  "6) If an external state truly blocks you, `yield` now with what you have plus the blocker.",
                );
                if (OPPORTUNISTIC_SCRIPT_RE.test(cmd)) {
                  guidance.push(
                    "Reading files or JSON: use the `read` / `glob` / `grep` tools instead of a python/node one-liner, and when you need JSON or file state fetch it all back in one command.",
                  );
                }
                if (forcedStop) {
                  guidance.push(
                    "This turn has been force-stopped: `yield` right now to deliver your current progress and the blocked command.",
                  );
                }
                return {
                  allow: false,
                  reason: `${CORRECTION_PREFIX} ${msg}. ${guidance.join(" ")}`,
                };
              }
            } else {
              tracker.repeatBlocks.delete(sig);
              tracker.recentCommands.push(sig);
              if (tracker.recentCommands.length > 20) {
                tracker.recentCommands.shift();
              }
            }

            // What the command does, in the form the shell rules understand.
            const analyzed = shellAnalysis(cmd).text;

            // 2c. Project memberCommands rules
            if (watch.memberCommands) {
              for (const rule of memberCommandRulesFor(watch.memberCommands, agent.role)) {
                let matched = false;
                try {
                  const re = new RegExp(rule.pattern, rule.flags);
                  matched = re.test(cmd) || (analyzed !== cmd && analyzed.search(re) >= 0);
                } catch {
                  matched = cmd.includes(rule.pattern);
                }
                if (matched) {
                  const hint = rule.reason ?? `Command matched forbidden pattern "${rule.pattern}"`;
                  const msg = `Project memberCommands rule blocked command in "${agent.name}": ${hint}`;
                  this.emitAlert({
                    agentId: agent.id,
                    agentName: agent.name,
                    parentSessionId: agent.parentSessionId,
                    role: agent.role,
                    rule: "memberCommands",
                    severity: "warning",
                    enforced: enforce,
                    message: msg,
                    suggestion: hint,
                  });
                  if (enforce) {
                    const attempt = this.bumpRuleBlockCount(tracker, "memberCommands");
                    const example =
                      attempt >= 2
                        ? this.formatRepeatedBlockExample("memberCommands")
                        : undefined;
                    return {
                      allow: false,
                      reason: example ? `${msg}\n${example}` : msg,
                    };
                  }
                }
              }
            }

            // 2d. scriptGuard: block working-tree roles mutating source files via shell scripts
            const scriptGuardOn =
              resolveForRole<boolean>(watch.scriptGuard, agent.role, true) ?? true;
            if (scriptGuardOn && isScriptGuardRole(agent.role)) {
              const isScriptEdit = SCRIPT_SOURCE_MUTATION_PATTERNS.some(
                (re) => re.test(cmd) || (analyzed !== cmd && analyzed.search(re) >= 0),
              );
              if (isScriptEdit) {
                const msg = `Script guard blocked modifying source code via bash script in role "${agent.role}".`;
                this.emitAlert({
                  agentId: agent.id,
                  agentName: agent.name,
                  parentSessionId: agent.parentSessionId,
                  role: agent.role,
                  rule: "scriptGuard",
                  severity: "warning",
                  enforced: enforce,
                  message: msg,
                  suggestion: `Use \`edit\`, \`write\`, or \`ast_edit\` instead of inline bash/python/node scripts or redirects to modify source files; dump old versions to temp/ or use \`git diff <rev> -- <file>\`.`,
                });
                if (enforce) {
                  const attempt = this.bumpRuleBlockCount(tracker, "scriptGuard");
                  const base = `${msg} Use \`edit\`, \`write\`, or \`ast_edit\` instead.`;
                  const example =
                    attempt >= 2
                      ? this.formatRepeatedBlockExample("scriptGuard")
                      : undefined;
                  return {
                    allow: false,
                    reason: example ? `${base}\n${example}` : base,
                  };
                }
              }
            }
          }
        }

        // 3. eval scriptGuard check for working-tree roles
        if (toolName === "eval") {
          const scriptGuardOn =
            resolveForRole<boolean>(watch.scriptGuard, agent.role, true) ?? true;
          const code = typeof input.args?.code === "string" ? input.args.code : "";
          if (
            scriptGuardOn &&
            isScriptGuardRole(agent.role) &&
            /(write_text|writeFileSync|open\s*\([^)]*['"]w)/i.test(code) &&
            SOURCE_FILE_EXT_RE.test(code)
          ) {
            const msg = `Script guard blocked modifying source code via \`eval\` in role "${agent.role}".`;
            this.emitAlert({
              agentId: agent.id,
              agentName: agent.name,
              parentSessionId: agent.parentSessionId,
              role: agent.role,
              rule: "scriptGuard",
              severity: "warning",
              enforced: enforce,
              message: msg,
              suggestion: `Use \`edit\` or \`write\` tools for source file edits.`,
            });
            if (enforce) {
              const attempt = this.bumpRuleBlockCount(tracker, "scriptGuard");
              const base = `${msg} Use \`edit\` or \`write\` instead.`;
              const example =
                attempt >= 2
                  ? this.formatRepeatedBlockExample("scriptGuard")
                  : undefined;
              return {
                allow: false,
                reason: example ? `${base}\n${example}` : base,
              };
            }
          }
        }

        // 4. memberWritePaths check on write/edit/ast_edit
        if (
          (toolName === "write" || toolName === "edit" || toolName === "ast_edit") &&
          watch.memberWritePaths
        ) {
          const rawPath = typeof input.args?.path === "string" ? input.args.path.trim() : "";
          if (rawPath && !/^(agent|history|proc):\/\//i.test(rawPath)) {
            const absPath = path.resolve(cwd, rawPath).replace(/\\/g, "/");
            const rel = path.relative(cwd, path.resolve(cwd, rawPath)).replace(/\\/g, "/");
            const matchesPattern = (pat: string): boolean => {
              if (matchSimpleGlob(rel, pat) || matchSimpleGlob(rawPath, pat)) {
                return true;
              }
              try {
                const re = new RegExp(pat);
                return re.test(rel) || re.test(rawPath) || re.test(absPath);
              } catch {
                return false;
              }
            };
            const matchesRoleKey = (roleKey: string): boolean => {
              if (roleKey === "*" || roleKey === agent.role) return true;
              return agent.role.startsWith(`${roleKey}-`);
            };

            for (const [key, entry] of Object.entries(watch.memberWritePaths)) {
              if (typeof entry === "string") {
                if (matchSimpleGlob(rel, key) || matchSimpleGlob(rawPath, key)) {
                  const msg = `Project memberWritePaths blocked "${rawPath}" (matched "${key}"): ${entry}`;
                  this.emitAlert({
                    agentId: agent.id,
                    agentName: agent.name,
                    parentSessionId: agent.parentSessionId,
                    role: agent.role,
                    rule: "memberWritePaths",
                    severity: "warning",
                    enforced: enforce,
                    message: msg,
                    suggestion: entry,
                  });
                  if (enforce) {
                    const attempt = this.bumpRuleBlockCount(tracker, "memberWritePaths");
                    const example =
                      attempt >= 2
                        ? this.formatRepeatedBlockExample("memberWritePaths")
                        : undefined;
                    return {
                      allow: false,
                      reason: example ? `${msg}\n${example}` : msg,
                    };
                  }
                }
              } else if (Array.isArray(entry) && matchesRoleKey(key)) {
                for (const item of entry) {
                  const pat = typeof item === "string" ? item : item.pattern;
                  const hint =
                    typeof item === "string"
                      ? `Blocked by memberWritePaths rule for role "${key}"`
                      : (item.reason ??
                        `Blocked by memberWritePaths rule for role "${key}"`);
                  if (matchesPattern(pat)) {
                    const msg = `Project memberWritePaths (${key}) blocked "${rawPath}": ${hint}`;
                    this.emitAlert({
                      agentId: agent.id,
                      agentName: agent.name,
                      parentSessionId: agent.parentSessionId,
                      role: agent.role,
                      rule: "memberWritePaths",
                      severity: "warning",
                      enforced: enforce,
                      message: msg,
                      suggestion: hint,
                    });
                    if (enforce) {
                      const attempt = this.bumpRuleBlockCount(
                        tracker,
                        "memberWritePaths",
                      );
                      const example =
                        attempt >= 2
                          ? this.formatRepeatedBlockExample("memberWritePaths")
                          : undefined;
                      return {
                        allow: false,
                        reason: example ? `${msg}\n${example}` : msg,
                      };
                    }
                  }
                }
              }
            }
          }
        }

        // 5. yield rules: replyMaxChars (observe + auto-degrade in yield tool) & memberDelivery
        if (toolName === "yield") {
          const replyMaxChars = resolveForRole<number>(watch.replyMaxChars, agent.role);
          const payloadText =
            typeof input.args?.data === "string"
              ? input.args.data
              : input.args?.data !== undefined
                ? JSON.stringify(input.args.data)
                : typeof input.args?.error === "string"
                  ? input.args.error
                  : "";

          if (replyMaxChars !== undefined && payloadText.length > replyMaxChars) {
            const overBy = payloadText.length - replyMaxChars;
            const msg = `Yield reply length (${payloadText.length} chars) exceeds replyMaxChars (${replyMaxChars}) by ${overBy} chars. The lead receives a trimmed copy and Core keeps the full result — no retry needed; keep yield data concise next time.`;
            this.emitAlert({
              agentId: agent.id,
              agentName: agent.name,
              parentSessionId: agent.parentSessionId,
              role: agent.role,
              rule: "replyMaxChars",
              severity: "warning",
              enforced: false,
              message: msg,
              suggestion: "Keep yield data concise; Core keeps the full result for the lead to read on demand.",
            });
          }

          if (watch.memberDelivery && input.args?.data && typeof input.args.data === "object") {
            const reqFields = watch.memberDelivery.requiredFields;
            if (Array.isArray(reqFields)) {
              const dataObj = input.args.data as Record<string, unknown>;
              const missing = reqFields.filter(
                (f): f is string => typeof f === "string" && !(f in dataObj),
              );
              if (missing.length > 0) {
                const msg = `Project memberDelivery requires fields [${missing.join(", ")}] in yield data.`;
                this.emitAlert({
                  agentId: agent.id,
                  agentName: agent.name,
                  parentSessionId: agent.parentSessionId,
                  role: agent.role,
                  rule: "memberDelivery",
                  severity: "warning",
                  enforced: enforce,
                  message: msg,
                  suggestion: `Include required fields: ${missing.join(", ")}.`,
                });
                if (enforce) {
                  return { allow: false, reason: msg };
                }
              }
            }
          }
        }

        return { allow: true };
      },
    };
  }
}
