import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import type { Kernel, Unsubscribe } from "@mira/kernel";
import { resolveContextTokens } from "@mira/runtime-api";
import type { AgentRecord, Store } from "@mira/store-api";
import {
  COMMAND_CONTRIBUTION_POINT,
  VALID_TEAM_SHAPES,
  classifyAgentsAttention,
  synthesizeTeamPlan,
  validateTeamPlanInput,
  type AttentionAlertLike,
  type CommandDefinition,
  type TeamContract,
  type TeamContractLookupResult,
  type TeamContractVersionSnapshot,
  type TeamPlanAgentSnapshot,
  type TeamPlanBriefEntry,
  type TeamPlanManifest,
  type TeamPlanView,
  type TeamShape,
  type TeamSizingSuggestion,
  isValidTeamShape,
  type TeamTimelineEvent,
  type TeamTimelineEventKind,
  type TeamTimelineResult,
} from "@mira/ui-api";
import type { AgentService } from "./agent-service.ts";
import {
  checkDispatchGates,
  formatDispatchGateBlock,
  resolveDispatchRole,
} from "./team-dispatch-gates.ts";
import { isAgentIsolationInfo } from "./agent-isolation.ts";
import {
  appendTeamStoredEvent,
  readTeamStoredEvents,
} from "./team-events.ts";
import {
  DEFAULT_TEAM_RIGOR_STRICT_LABELS,
  evaluateMergeReadiness,
  matchesAnyPattern,
  maxRigorLevel,
  predictOpeningRigor,
  type MergeReadinessResult,
  type MissingVerdictRequirement,
  type RigorPredictionSource,
  type SessionRigorPrediction,
  type TeamRigorLevel,
  type TeamRigorOverride,
} from "./team-rigor.ts";
import {
  captureGitTargetSnapshot,
  collectWorkspaceChanges,
  resolveCommitTreeHash,
  verdictMatchesCommit,
} from "./agent-verdict.ts";
import { shellAnalysis } from "./powershell-analysis.ts";
import { fetchSharedVerdicts } from "./shared-verdicts.ts";
import {
  collectSessionAuthorAttributions,
  formatConflictingAuthors,
  parseModelStringToRef,
  vendorOf,
  type CommitAuthorAttribution,
} from "./model-vendor.ts";
import { computeTeamSizingSuggestion } from "./team-sizing.ts";
import {
  DEFAULT_CHANGE_GATE_BLOCKED_LABELS,
  DEFAULT_CHANGE_GATE_BLOCKED_PATHS,
  DEFAULT_GUARD_ALLOW,
  type LayeredConfigService,
  type PromptTemplateRegistry,
  type TeamConfig,
} from "./config/index.ts";
import {
  DEFAULT_MIRA_HOME_DIR,
  externalProjectTeamProfilePath,
  globalTeamProfilePath,
  isEnglishUiLanguage,
  type MiraConfigStore,
  projectTeamProfilePath,
} from "./mira-config.ts";
import {
  isRoleForbiddenByList,
  type RoleDescriptor,
  type RoleDiscoverySource,
  type RoleRegistry,
} from "./role-registry.ts";
import { matchesDangerousCommand, stripHeredocBodies } from "./tool-permissions.ts";
import { AppError } from "./errors.ts";
import type { GitService } from "./git-service.ts";
import {
  HOOK_EXTENSION_POINT,
  type HookHandler,
  type HookInvocation,
  type HookVerdict,
} from "./hook-service.ts";
import type { ModelService } from "./model-service.ts";
import type { SessionInboxService } from "./session-inbox.ts";
import type {
  SessionRuntimeEventPayload,
  SessionService,
} from "./session-service.ts";

import {
  detectTeamModeIntent,
  LEAD_TEAM_MODE_WRITE_TOOLS,
  TEAM_APPROVAL_ROUTED_TOPIC,
  TEAM_MODE_UPDATED_TOPIC,
  type TeamModeIntentResult,
  type TeamModeSource,
  type TeamModeState,
  type TeamModeValue,
  type TeamTierValue,
} from "./team-mode-intent.ts";

export {
  detectTeamModeIntent,
  LEAD_TEAM_MODE_WRITE_TOOLS,
  TEAM_APPROVAL_ROUTED_TOPIC,
  TEAM_MODE_UPDATED_TOPIC,
  type TeamModeIntentResult,
  type TeamModeSource,
  type TeamModeState,
  type TeamModeValue,
  type TeamTierValue,
};

const execFileAsync = promisify(execFile);

const TEAM_MODE_KV_PREFIX = "team_mode:";
const TEAM_PLAN_KV_PREFIX = "team_plan:";
const TEAM_RIGOR_KV_PREFIX = "team_rigor:";
export const TEAM_PLAN_UPDATED_TOPIC = "team.plan.updated";
export const MAX_TEAM_PLAN_BYTES = 32 * 1024;
const TEAM_TOOLS = new Set(["task", "wait", "team_mode"]);

const LEAD_GUARD_HOOK_ID = "core.team-lead-guard";
/** Lead guard deadline; on timeout/error the call is allowed and audited. */
export const LEAD_GUARD_TIMEOUT_MS = 2_000;
/** Conservative fallback context window (matches `session-service.ts`) on cold cache. */
export const FALLBACK_CONTEXT_WINDOW = 128_000;
/** Cache TTL for resolved model context windows. */
export const CONTEXT_WINDOW_CACHE_TTL_MS = 30_000;
/** Independent timeout for background context-window warm-up so a hung runtime releases the key. */
export const CONTEXT_WINDOW_WARM_TIMEOUT_MS = 3_000;
/** Emitted with a `LeadGuardAuditEntry` whenever the lead guard fails open. */
export const TEAM_GUARD_AUDIT_TOPIC = "team.guard.audit";

export interface LeadGuardAuditEntry {
  readonly hookId: string;
  readonly outcome: "fail-open";
  readonly sessionId?: string;
  readonly toolName?: string;
  readonly error: string;
  readonly at: number;
}

export interface TeamRoleSummaryItem {
  readonly name: string;
  readonly label: string;
  readonly description: string;
  readonly source: RoleDiscoverySource;
  readonly modelSpec: string | readonly string[] | null;
  readonly resolvedModel: NonNullable<RoleDescriptor["resolvedModel"]> | null;
  readonly resolvedModelRef: string | null;
  readonly resolvedModelLabel: string | null;
  readonly thinkingLevel: string | null;
  readonly readOnly: boolean;
  readonly blocking: boolean;
  readonly reviewsPeers: boolean;
  readonly disabled: boolean;
  readonly forbiddenByGuard: boolean;
  readonly spawns: readonly string[] | "*" | null;
}

export interface TeamRolesListView {
  readonly kind: "list";
  readonly sessionId: string;
  readonly cwd: string;
  readonly total: number;
  readonly roles: readonly TeamRoleSummaryItem[];
  readonly detailHint: string;
}

export interface TeamRoleDetailView {
  readonly kind: "detail";
  readonly sessionId: string;
  readonly cwd: string;
  readonly role: {
    readonly name: string;
    readonly label: string;
    readonly description: string;
    readonly source: RoleDiscoverySource;
    readonly filePath: string | null;
    readonly modelSpec: string | readonly string[] | null;
    readonly resolvedModel: NonNullable<RoleDescriptor["resolvedModel"]> | null;
    readonly resolvedModelRef: string | null;
    readonly resolvedModelLabel: string | null;
    readonly thinkingLevel: string | null;
    readonly readOnly: boolean;
    readonly blocking: boolean;
    readonly askUser: boolean;
    readonly reviewsPeers: boolean;
    readonly disabled: boolean;
    readonly forbiddenByGuard: boolean;
    readonly spawns: readonly string[] | "*" | null;
    readonly tools: readonly string[] | null;
    readonly autoloadSkills: readonly string[];
    readonly guardrails: RoleDescriptor["guardrails"] | null;
    readonly warnings: readonly string[];
    readonly body: string;
  };
}

export interface TeamDeliveryPolicySummary {
  readonly repo: string | null;
  readonly deliveryTarget: string | null;
  readonly claimMode: string | null;
  readonly requireClaimBeforeWork: boolean | null;
  readonly changeGate: {
    readonly blockedPaths: readonly string[];
    readonly sqlScan: boolean;
    readonly blockedLabels: readonly string[];
  };
  readonly mergeGateRequestCommand: string;
}

export interface TeamGuardView {
  readonly sessionId: string;
  readonly cwd: string;
  readonly mode: TeamModeValue;
  readonly tier: TeamTierValue;
  readonly guardEnabled: boolean;
  readonly userLocked: boolean;
  readonly manualOverride: boolean;
  readonly source: TeamModeSource;
  readonly directFixEnabled: boolean;
  readonly guard: {
    readonly enabled: boolean;
    readonly forbidRoles: readonly string[];
    readonly flowAllow: readonly string[];
    readonly allowPaths: readonly string[];
    readonly leadPathsAlways: readonly string[];
    readonly continuationLimit: number | null;
    readonly contextGate: TeamConfig["guard"]["contextGate"] | null;
    readonly gates: readonly string[];
    readonly passedGates: readonly string[];
  };
  readonly profile: {
    readonly source: string;
    readonly filePath: string | null;
    readonly hasContent: boolean;
  };
  readonly deliveryPolicy: TeamDeliveryPolicySummary;
  readonly userOnlyControls: {
    readonly guardOff: string;
    readonly teamOff: string;
    readonly note: string;
  };
  readonly configErrors: readonly string[];
}

const SESSION_EVENT_TOPIC_NAME = "session.event";
const SESSION_COMPACTED_TOPIC_NAME = "session.compacted";
const SESSION_SHAKEN_TOPIC_NAME = "session.shaken";
const AGENT_UPDATED_TOPIC_NAME = "agent.updated";
const GIT_UPDATED_TOPIC_NAME = "git.updated";

function parseTeamProfileDefaults(content: string): {
  readonly team?: TeamModeValue;
  readonly tier?: TeamTierValue;
} {
  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content.trimStart());
  if (!fmMatch?.[1]) return {};
  let team: TeamModeValue | undefined;
  let tier: TeamTierValue | undefined;
  for (const rawLine of fmMatch[1].split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const kv = /^([a-zA-Z0-9_-]+)\s*:\s*(.+)$/.exec(line);
    if (!kv) continue;
    const key = kv[1]!.toLowerCase();
    const val = kv[2]!.trim().replace(/^["']|["']$/g, "").toLowerCase();
    if (key === "team" || key === "teammode" || key === "defaultteammode" || key === "default_team_mode") {
      if (val === "on" || val === "true") team = "on";
      else if (val === "off" || val === "false") team = "off";
    } else if (key === "tier" || key === "teamtier" || key === "default_tier") {
      if (val === "full" || val === "light") tier = val;
    }
  }
  return { ...(team ? { team } : {}), ...(tier ? { tier } : {}) };
}

function suggestLeadDelegationRole(
  team: TeamConfig | undefined,
  kind: "write" | "read" | "exec",
): string {
  const allowed =
    team?.flow.allow && team.flow.allow.length > 0
      ? team.flow.allow
      : team?.guard.roles && team.guard.roles.length > 0
        ? team.guard.roles
        : [];
  if (kind === "read") {
    const readPreferred = allowed.find((r) =>
      /explore|research|review|inspect|search/i.test(r),
    );
    return readPreferred ?? "explorer";
  }
  if (kind === "exec") {
    const execPreferred = allowed.find((r) =>
      /coder|qa|test|dev|implement/i.test(r),
    );
    return execPreferred ?? "coder";
  }
  const writePreferred = allowed.find((r) =>
    /coder|dev|implement|fix/i.test(r),
  );
  return writePreferred ?? "coder";
}

export interface TeamBatchChecklistItem {
  readonly text: string;
  readonly done: boolean;
}

export interface TeamBatchInfo {
  readonly found: boolean;
  readonly path?: string;
  readonly workId?: string;
  readonly title?: string;
  readonly summary?: string;
  readonly updatedAt?: number;
  readonly items?: readonly TeamBatchChecklistItem[];
}

interface PersistedTeamModeRecord {
  readonly sessionId: string;
  readonly mode?: TeamModeValue;
  readonly tier?: TeamTierValue;
  readonly guardEnabled?: boolean;
  readonly manualOverride?: boolean;
  readonly manualTierOverride?: boolean;
  readonly userLocked?: boolean;
  readonly source?: TeamModeSource;
  readonly escalationReason?: string;
  readonly updatedAt: number;
}

interface PersistedTeamRigorRecord {
  readonly sessionId: string;
  readonly raised?: TeamRigorLevel;
  readonly override?: TeamRigorOverride;
  readonly prediction?: SessionRigorPrediction;
  readonly updatedAt: number;
}

export interface SessionRigorTargetReadiness {
  readonly label: string;
  readonly cwd: string;
  readonly agentId?: string;
  readonly headSha?: string;
  readonly treeHash?: string;
  readonly baseRef?: string;
  readonly files: readonly string[];
  readonly readiness: MergeReadinessResult;
}

export interface SessionRigorReadinessResult extends MergeReadinessResult {
  readonly sessionId: string;
  readonly cwd: string;
  readonly headSha?: string;
  readonly treeHash?: string;
  readonly baseRef?: string;
  readonly files: readonly string[];
  readonly hasChanges: boolean;
  readonly deliveryTarget?: "auto" | "pr";
  readonly predictedLevel?: TeamRigorLevel;
  readonly predictedReasons?: readonly string[];
  readonly prediction?: SessionRigorPrediction;
  readonly targets: readonly SessionRigorTargetReadiness[];
}

function matchPathRuleMap(
  targetPath: string,
  cwd: string,
  rules: Readonly<Record<string, string | null>> | undefined,
): { readonly pattern: string; readonly hint: string } | undefined {
  if (!rules) return undefined;
  const normalizedAbs = path.resolve(cwd, targetPath).replace(/\\/g, "/");
  const normalizedRel = path.relative(cwd, normalizedAbs).replace(/\\/g, "/");
  for (const [pattern, hint] of Object.entries(rules)) {
    const p = pattern.trim();
    if (!p || typeof hint !== "string" || !hint.trim()) continue;
    if (
      normalizedRel === p ||
      normalizedRel.startsWith(p.endsWith("/") ? p : `${p}/`) ||
      matchesAnyPattern(normalizedRel, [p]) ||
      matchesAnyPattern(normalizedAbs, [p])
    ) {
      return { pattern: p, hint };
    }
  }
  return undefined;
}

function isAllowedTarget(
  target: string,
  cwd: string,
  allowList: readonly string[],
): boolean {
  const trimmed = target.trim();
  if (!trimmed) return false;
  if (/^(agent|contract|history|proc|team):\/\//i.test(trimmed)) return true;
  const resolvedCwd = path.resolve(cwd);
  const resolvedAbs = path.resolve(resolvedCwd, trimmed);
  const normalizedAbs = resolvedAbs.replace(/\\/g, "/");
  const normalizedRel = path.relative(resolvedCwd, resolvedAbs).replace(/\\/g, "/");
  const isOutsideCwd =
    normalizedRel.startsWith("..") || path.isAbsolute(normalizedRel);

  for (const entry of allowList) {
    const a = entry.trim().replace(/\\/g, "/");
    if (!a) continue;
    if (path.isAbsolute(a)) {
      const resolvedAllow = path.resolve(a).replace(/\\/g, "/");
      const prefix = resolvedAllow.endsWith("/") ? resolvedAllow : `${resolvedAllow}/`;
      if (normalizedAbs === resolvedAllow || normalizedAbs.startsWith(prefix)) {
        return true;
      }
      continue;
    }
    if (isOutsideCwd) continue;
    const cleanAllow = a.replace(/^\.\//, "");
    if (cleanAllow.endsWith("/")) {
      const dirName = cleanAllow.slice(0, -1);
      if (normalizedRel === dirName || normalizedRel.startsWith(cleanAllow)) {
        return true;
      }
    } else if (
      normalizedRel === cleanAllow ||
      normalizedRel.startsWith(`${cleanAllow}/`)
    ) {
      return true;
    }
    if (matchesAnyPattern(normalizedRel, [cleanAllow])) return true;
  }
  return false;
}

/**
 * Splits a shell command into segments separated by `&&`, `||`, `;`, `|`, or newlines
 * while respecting single and double quotes.
 */
function splitShellSegments(rawCmd: string): string[] {
  // Heredoc bodies are data: never parse their lines as commands/redirections.
  const cmd = stripHeredocBodies(rawCmd);
  const segments: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  let escaped = false;

  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i]!;
    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      cur += ch;
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === "#") {
      // Strip shell comments to end of line
      while (i < cmd.length && cmd[i] !== "\n") i++;
      continue;
    }
    const next = cmd[i + 1];
    if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
      if (cur.trim()) segments.push(cur.trim());
      cur = "";
      i++;
      continue;
    }
    if (ch === ";" || ch === "|" || ch === "\n") {
      if (cur.trim()) segments.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) segments.push(cur.trim());
  return segments;
}

function tokenizeSegment(segment: string): string[] {
  const tokens: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  let escaped = false;

  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!;
    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur) {
        tokens.push(cur);
        cur = "";
      }
      continue;
    }
    cur += ch;
  }
  if (cur) tokens.push(cur);
  return tokens;
}

const STRICT_READONLY_XARGS_TARGETS = new Set([
  "ls",
  "cat",
  "head",
  "tail",
  "wc",
  "rg",
  "grep",
  "echo",
  "printf",
  "file",
  "stat",
  "basename",
  "dirname",
  "readlink",
  "realpath",
  "md5",
  "shasum",
  "sha256sum",
]);

function stripLeadingEnvAssignments(segment: string): string {
  return segment
    .trim()
    .replace(/^(?:[A-Z_][A-Z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)\s+)+/, "")
    .replace(/^rtk\s+/, "");
}

function stripHarmlessRedirections(segment: string): string {
  return segment
    .replace(/\b[012]?>\s*\/dev\/null\b/g, "")
    .replace(/\b[012]?>&\s*[012]\b/g, "");
}

function hasUnsafeOutputRedirection(segment: string): boolean {
  // Strip harmless `2>/dev/null` and `2>&1` / `>&2`
  const stripped = stripHarmlessRedirections(segment);
  return /(?:^|[^<])>>?/.test(stripped);
}

function isMutatingGhApiSegment(normalized: string): boolean {
  if (!/^gh\s+api\b/i.test(normalized)) return false;
  if (/(?:^|\s)(?:-X|--method)(?:\s+|=)(?!GET\b|HEAD\b)[A-Z]+/i.test(normalized)) {
    return true;
  }
  if (/(?:^|\s)(?:-f|-F|--field|--raw-field|--input)\b/.test(normalized)) {
    return true;
  }
  return false;
}

function isReadOnlyShellSegment(segment: string, allowList: readonly string[]): boolean {
  const trimmed = segment.trim();
  if (!trimmed) return true;

  // Reject command substitutions containing mutating ops
  if (/\$\([^)]*\)|`[^`]*`/.test(trimmed)) {
    return false;
  }

  // Reject output redirections
  if (hasUnsafeOutputRedirection(trimmed)) {
    return false;
  }

  const normalized = stripLeadingEnvAssignments(trimmed);
  if (!normalized) return true;

  // Reject find with mutating actions (-exec, -execdir, -ok, -okdir, -delete, -fprint, -fprintf, -fls)
  if (
    /^find\b/i.test(normalized) &&
    /\s-(?:exec|execdir|ok|okdir|delete|fprint|fprintf|fls)\b/i.test(normalized)
  ) {
    return false;
  }

  // Inspect xargs carefully: only allow strictly read-only target commands
  if (/^xargs\b/i.test(normalized)) {
    const tokens = tokenizeSegment(normalized).slice(1);
    let targetCmd: string | undefined;
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]!;
      if (tok === "--") {
        targetCmd = tokens[i + 1];
        break;
      }
      if (tok.startsWith("-")) {
        // Options that take an argument: -I, -n, -L, -P, -d, -E, -s, -J
        if (/^-[InLPdEsJ]$/.test(tok)) {
          i++;
        }
        continue;
      }
      targetCmd = tok;
      break;
    }
    if (!targetCmd) return true; // `xargs` with no command defaults to echo
    return STRICT_READONLY_XARGS_TARGETS.has(path.basename(targetCmd).toLowerCase());
  }

  // `gh api` is read-only only for GET/HEAD requests without payload/mutation flags
  if (/^gh\s+api\b/i.test(normalized)) {
    return !isMutatingGhApiSegment(normalized);
  }

  for (const entry of allowList) {
    const a = entry.trim();
    if (a && (normalized === a || normalized.startsWith(`${a} `))) {
      return true;
    }
  }

  if (
    /^(git\s+(?:(?:--no-pager|-C\s+\S+)\s+)*(?:status|diff|diff-tree|log|shortlog|reflog|show|branch|rev-parse|rev-list|ls-files|ls-tree|remote|tag|describe|fetch|blame|count-objects|stash\s+list|worktree\s+list|config\s+(?:(?:--local|--global|--system)\s+)*(?:--get(?:-[a-z-]+)?|--list|-l))\b|gh\s+(?:(?:issue|pr|run)\s+(?:view|list|status|diff|checks)|auth\s+status|repo\s+view)\b|cd\b|ls\b|pwd\b|cat\b|head\b|tail\b|wc\b|rg\b|grep\b|find\b|which\b|echo\b|printf\b|sort\b|uniq\b|cut\b|tr\b|jq\b|stat\b|file\b|true\b|false\b)/i.test(
      normalized,
    )
  ) {
    return true;
  }
  return false;
}

function isReadOnlyShellCommand(cmd: string, allowList: readonly string[]): boolean {
  const trimmed = cmd.trim();
  if (!trimmed) return true;
  const segments = splitShellSegments(trimmed);
  if (segments.length === 0) return true;
  return segments.every((seg) => isReadOnlyShellSegment(seg, allowList));
}

/**
 * Lead-owned coordination writes: GitHub issue/PR metadata bookkeeping. These are
 * single-point, non-parallel actions that never touch the workspace, so team mode
 * (which only delegates implementation edits) must not push them onto a teammate:
 * a teammate would first have to claim the issue, which the read-only triage flow
 * forbids, which would deadlock all three ways.
 */
const LEAD_ATOMIC_GH_WRITE_COMMANDS: ReadonlySet<string> = new Set([
  "issue edit",
  "issue comment",
  "issue close",
  "issue reopen",
  "pr edit",
  "pr comment",
]);

/**
 * Returns the shell text that is *not* inside a quoted string. Quoted payloads
 * (issue bodies, commit messages) are data, not shell syntax, so `>` or `rm`
 * inside them must not be read as redirections or commands.
 */
function unquotedShellText(command: string): string {
  let out = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote) {
      if (ch === "\\" && quote === '"') {
        i++;
        continue;
      }
      if (ch === quote) {
        quote = null;
        out += " ";
      }
      continue;
    }
    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      out += " ";
      continue;
    }
    out += ch;
  }
  return out;
}

function textOutsideSingleQuotes(command: string): string {
  let out = "";
  let inDouble = false;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (ch === "\\") {
      out += command.slice(i, i + 2);
      i++;
      continue;
    }
    if (ch === '"') inDouble = !inDouble;
    if (ch === "'" && !inDouble) {
      const close = command.indexOf("'", i + 1);
      if (close === -1) return out;
      out += " ";
      i = close;
      continue;
    }
    out += ch;
  }
  return out;
}

/**
 * True when the segment is exactly one `gh` bookkeeping write (issue/PR
 * title, body, labels, comments, open/close) with no shell escape hatch.
 * Command substitution and real (unquoted) redirections are rejected so those
 * segments still go through the generic mutating scan instead of being blessed.
 */
function isLeadAtomicGhWriteSegment(segment: string): boolean {
  const trimmed = segment.trim();
  if (!trimmed) return false;
  // Single-quoted text (issue bodies with Markdown code fences) never expands;
  // only check substitutions where the shell would actually evaluate them.
  const expandable = textOutsideSingleQuotes(trimmed);
  if (expandable.includes("$(") || expandable.includes("`")) return false;
  if (/[<>]/.test(unquotedShellText(trimmed))) return false;
  // `FOO=1 gh issue edit …` and `rtk gh issue …` keep the same intent.
  const normalized = stripLeadingEnvAssignments(trimmed);
  const tokens = tokenizeSegment(normalized);
  if (path.basename(tokens[0] ?? "").toLowerCase() !== "gh") return false;
  const subcommand = `${(tokens[1] ?? "").toLowerCase()} ${(tokens[2] ?? "").toLowerCase()}`;
  return LEAD_ATOMIC_GH_WRITE_COMMANDS.has(subcommand);
}

const LEAD_COORDINATION_SCRIPT_NAMES = new Set([
  "claim.sh",
  "overlap.sh",
  "issue-status.sh",
]);

const TIMELINE_KIND_ORDER: Readonly<Record<TeamTimelineEventKind, number>> = {
  contract: 0,
  dispatch: 1,
  peer_routed: 2,
  fix: 3,
  recheck: 4,
  escalate: 5,
  resumed: 6,
  yield: 7,
  failed: 8,
  applied: 9,
  user_action: 10,
};

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function conciseYieldSummary(yieldData: unknown): string {
  if (typeof yieldData === "string") {
    return yieldData.replace(/\s+/g, " ").trim().slice(0, 120) || "Delivered";
  }
  if (yieldData && typeof yieldData === "object" && !Array.isArray(yieldData)) {
    const rec = yieldData as Record<string, unknown>;
    for (const key of [
      "summary",
      "message",
      "conclusion",
      "verdict",
      "title",
      "status",
    ]) {
      const val = rec[key];
      if (typeof val === "string" && val.trim().length > 0) {
        return val.replace(/\s+/g, " ").trim().slice(0, 120);
      }
    }
    try {
      return (JSON.stringify(yieldData) ?? "Delivered")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 120);
    } catch {
      return "Delivered";
    }
  }
  return (
    String(yieldData ?? "Delivered")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 120) || "Delivered"
  );
}

/**
 * Allows project-level issue claim & status coordination scripts (`claim.sh`,
 * `overlap.sh`, `issue-status.sh`) invoked directly or via `bash`/`sh`, with
 * no command substitution or file-writing redirections.
 */
function isLeadCoordinationScriptSegment(segment: string): boolean {
  const trimmed = stripHarmlessRedirections(segment).trim();
  if (!trimmed) return false;
  const expandable = textOutsideSingleQuotes(trimmed);
  if (expandable.includes("$(") || expandable.includes("`")) return false;
  if (/[<>]/.test(unquotedShellText(trimmed))) return false;
  const normalized = stripLeadingEnvAssignments(trimmed);
  const tokens = tokenizeSegment(normalized);
  const firstBase = path.basename(tokens[0] ?? "").toLowerCase();
  if (LEAD_COORDINATION_SCRIPT_NAMES.has(firstBase)) {
    return true;
  }
  if (firstBase === "bash" || firstBase === "sh") {
    const scriptTok = tokens.slice(1).find((t) => !t.startsWith("-"));
    const scriptBase = path.basename(scriptTok ?? "").toLowerCase();
    return LEAD_COORDINATION_SCRIPT_NAMES.has(scriptBase);
  }
  return false;
}

const ALWAYS_BLOCKED_LEAD_MUTATION_RE =
  /^(?:git\s+(?:commit|add|checkout|reset|clean|apply|merge|rebase|stash|cherry-pick|revert)\b|npm\s+install\b|bun\s+(?:add|install|remove)\b)|^find\b[^\n]*\s-(?:exec|execdir|ok|okdir|delete|fprint|fprintf|fls)\b|\b(?:python3?|node|ruby|perl)\s+-[a-z]*[ce]\b/i;

const MUTATING_LEAD_SEGMENT_RE =
  /(?:>>?|\b(?:rm|mv|cp|tee|touch|mkdir|rmdir|chmod|chown|ln|dd|truncate)\b|\bsed\s+-i|\bperl\s+-[a-z]*i|\bgit\s+(?:commit|add|checkout|reset|clean|apply|merge|rebase|stash|cherry-pick|revert)\b|\bnpm\s+install\b|\bbun\s+(?:add|install|remove)\b|\bxargs\b)/i;

function extractMutatingSegmentTargets(segment: string): readonly string[] | null {
  const targets: string[] = [];

  // 1. Check output redirections (excluding /dev/null and fd dups like 2>&1)
  const stripped = segment
    .replace(/\b[012]?>\s*\/dev\/null\b/g, "")
    .replace(/\b[012]?>&\s*[012]\b/g, "");
  const redirRe = />>?\s*(?:"([^"]+)"|'([^']+)'|([^\s;|&<>]+))/g;
  let m: RegExpExecArray | null = redirRe.exec(stripped);
  while (m) {
    const p = (m[1] ?? m[2] ?? m[3] ?? "").trim();
    if (!p || /[$*?`]/.test(p)) return null;
    targets.push(p);
    m = redirRe.exec(stripped);
  }

  const tokens = tokenizeSegment(stripped.replace(/>>?\s*(?:"[^"]+"|'[^']+'|[^\s;|&<>]+)/g, ""));
  const cmdName = path.basename(tokens[0] ?? "").toLowerCase();
  const operands = tokens.slice(1).filter((t) => !t.startsWith("-"));

  if (cmdName === "tee" || cmdName === "rm" || cmdName === "touch" || cmdName === "mkdir" || cmdName === "rmdir") {
    if (operands.length === 0) return null;
    for (const op of operands) {
      if (/[$*?`]/.test(op)) return null;
      targets.push(op);
    }
  } else if (cmdName === "cp" || cmdName === "mv" || cmdName === "ln") {
    if (operands.length < 2) return null;
    const dest = operands[operands.length - 1]!;
    if (/[$*?`]/.test(dest)) return null;
    targets.push(dest);
    // mv also mutates source paths
    if (cmdName === "mv") {
      for (const src of operands.slice(0, -1)) {
        if (/[$*?`]/.test(src)) return null;
        targets.push(src);
      }
    }
  } else if (cmdName === "sed" && /\s-i\b/.test(segment)) {
    // Last operand(s) after script are file targets; conservatively require at least 2 operands
    if (operands.length < 2) return null;
    for (const fileArg of operands.slice(1)) {
      if (/[$*?`]/.test(fileArg)) return null;
      targets.push(fileArg);
    }
  }

  return targets.length > 0 ? targets : null;
}

function formatLeadBashBlockReason(
  seg: string,
  kind: "mutating" | "xargs" = "mutating",
  isEn = true,
  unlockHint?: string,
): string {
  const compact = seg.trim().replace(/\s+/g, " ");
  const snippet = compact.length > 80 ? `${compact.slice(0, 77)}...` : compact;
  if (isEn) {
    const label = kind === "xargs" ? "mutating `xargs` command" : "mutating bash command";
    const hint =
      unlockHint ??
      "User-only switch (do NOT execute via bash yourself): ask the user to toggle in the UI, or have the user run `mira team guard off --session <id>` (keep team mode, disable only the lead guard) or `mira session team off --session <id>` (exit team mode) in their terminal.";
    return `Team lead guard blocked ${label} while team mode is on. Blocked segment: "${snippet}". Delegate via \`task\` (coder/coder-pro) for workspace changes; Issue/PR metadata writes (\`gh issue edit|comment|close\`) are always allowed for the lead. ${hint}`;
  }
  const label = kind === "xargs" ? "修改类 `xargs` 命令" : "修改类 bash 命令";
  const hint =
    unlockHint ??
    "用户专属开关（代理切勿自行通过 bash 执行）：请提示用户在界面切换，或由用户在终端运行 `mira team guard off --session <id>`（保留团队模式、仅关闭主控护栏）或 `mira session team off --session <id>`（退出团队模式）。";
  return `团队主控护栏已拦截团队模式下的${label}。被拦截片段：「${snippet}」。工作区改动请通过 \`task\` 委派给 coder/coder-pro 队员；Issue/PR 元数据写回（\`gh issue edit|comment|close\`）主控可直接执行。${hint}`;
}

function expandHomePath(raw: string, cwd: string): string {
  const trimmed = raw.trim();
  if (trimmed === "~") return os.homedir();
  if (trimmed.startsWith("~/")) return path.join(os.homedir(), trimmed.slice(2));
  return path.resolve(cwd, trimmed);
}

function isInsideOrEqualPath(candidate: string, base: string): boolean {
  const rel = path.relative(path.resolve(base), path.resolve(candidate));
  return !rel.startsWith("..") && !path.isAbsolute(rel);
}

function extractGitWorktreeAddTargets(
  segments: readonly string[],
  cwd: string,
): string[] {
  const targets: string[] = [];
  for (const seg of segments) {
    const normalized = stripLeadingEnvAssignments(seg);
    const tokens = tokenizeSegment(normalized);
    if (path.basename(tokens[0] ?? "").toLowerCase() !== "git") continue;
    let idx = 1;
    while (idx < tokens.length) {
      const tok = tokens[idx]!;
      if (tok === "-C" || tok === "-c" || tok === "--git-dir" || tok === "--work-tree") {
        idx += 2;
        continue;
      }
      if (tok.startsWith("-")) {
        idx += 1;
        continue;
      }
      break;
    }
    if (tokens[idx] !== "worktree" || tokens[idx + 1] !== "add") continue;
    let pIdx = idx + 2;
    while (pIdx < tokens.length) {
      const tok = tokens[pIdx]!;
      if (tok === "-b" || tok === "-B") {
        pIdx += 2;
        continue;
      }
      if (tok.startsWith("-")) {
        pIdx += 1;
        continue;
      }
      if (!/[$*?`]/.test(tok)) {
        targets.push(expandHomePath(tok, cwd));
      }
      break;
    }
  }
  return targets;
}

/**
 * Allows the lead to prepare external git worktree parent directories via `mkdir -p`
 * (e.g. `mkdir -p ~/.mira/worktrees/demo && git worktree add ...`) without unlocking
 * direct source-file mutations inside the repository or worktree.
 */
function isLeadWorktreeDirMkdirSegment(
  segment: string,
  allSegments: readonly string[],
  cwd: string,
  projectWorktreeDir?: string,
): boolean {
  const trimmed = segment.trim();
  if (!trimmed) return false;
  const expandable = textOutsideSingleQuotes(trimmed);
  if (expandable.includes("$(") || expandable.includes("`")) return false;
  if (/[<>]/.test(unquotedShellText(trimmed))) return false;
  const normalized = stripLeadingEnvAssignments(trimmed);
  const tokens = tokenizeSegment(normalized);
  if (path.basename(tokens[0] ?? "").toLowerCase() !== "mkdir") return false;
  const operands: string[] = [];
  for (const tok of tokens.slice(1)) {
    if (tok.startsWith("-")) continue;
    if (/[$*?`]/.test(tok)) return false;
    operands.push(tok);
  }
  if (operands.length === 0) return false;

  const resolvedCwd = path.resolve(cwd);
  const wtAddTargets = extractGitWorktreeAddTargets(allSegments, cwd);
  const resolvedProjectWtDir = projectWorktreeDir
    ? path.resolve(projectWorktreeDir)
    : undefined;
  const resolvedProjectWtParent = resolvedProjectWtDir
    ? path.dirname(resolvedProjectWtDir)
    : undefined;

  return operands.every((op) => {
    const abs = expandHomePath(op, cwd);
    // Never bless creating directories inside the main repository checkout itself.
    if (isInsideOrEqualPath(abs, resolvedCwd)) return false;
    if (
      resolvedProjectWtDir &&
      (isInsideOrEqualPath(abs, resolvedProjectWtDir) ||
        (resolvedProjectWtParent !== undefined && abs === resolvedProjectWtParent))
    ) {
      return true;
    }
    return wtAddTargets.some(
      (wtTarget) =>
        !isInsideOrEqualPath(wtTarget, resolvedCwd) &&
        isInsideOrEqualPath(wtTarget, abs),
    );
  });
}

export function checkLeadBashCommand(
  cmd: string,
  cwd: string,
  allowList: readonly string[],
  isEn = true,
  unlockHint?: string,
  projectWorktreeDir?: string,
): HookVerdict {
  if (!cmd.trim()) return { allow: true };
  cmd = shellAnalysis(cmd).text;
  if (isReadOnlyShellCommand(cmd, allowList)) return { allow: true };
  const segments = splitShellSegments(cmd);
  for (const seg of segments) {
    if (isReadOnlyShellSegment(seg, allowList)) continue;
    // The lead's own atomic GitHub bookkeeping writes are not
    // workspace edits — allow them before the mutating scan so quoted issue
    // bodies (`>`, `rm`, `cp` in the text) cannot trip it.
    if (isLeadAtomicGhWriteSegment(seg)) continue;
    if (isLeadCoordinationScriptSegment(seg)) continue;
    if (isLeadWorktreeDirMkdirSegment(seg, segments, cwd, projectWorktreeDir)) {
      continue;
    }
    const normalized = stripLeadingEnvAssignments(seg);
    if (ALWAYS_BLOCKED_LEAD_MUTATION_RE.test(normalized) || isMutatingGhApiSegment(normalized)) {
      return {
        allow: false,
        reason: formatLeadBashBlockReason(seg, "mutating", isEn, unlockHint),
      };
    }
    const strippedSeg = stripHarmlessRedirections(normalized);
    if (MUTATING_LEAD_SEGMENT_RE.test(strippedSeg)) {
      if (/^xargs\b/i.test(normalized)) {
        return {
          allow: false,
          reason: formatLeadBashBlockReason(seg, "xargs", isEn, unlockHint),
        };
      }
      const targets = extractMutatingSegmentTargets(normalized);
      if (!targets?.every((t) => isAllowedTarget(t, cwd, allowList))) {
        return {
          allow: false,
          reason: formatLeadBashBlockReason(seg, "mutating", isEn, unlockHint),
        };
      }
    }
  }
  return { allow: true };
}

const LEAD_EVAL_FS_MUTATION_RE =
  /\b(?:writeFileSync|writeFile|appendFileSync|appendFile|unlinkSync|unlink|rmSync|rmdirSync|rmdir|renameSync|rename|copyFileSync|copyFile|mkdirSync|mkdir|chmodSync|chmod|chownSync|chown|truncateSync|truncate|createWriteStream|outputFile|outputFileSync|write_text|write_bytes)\s*\(|\bBun\.write\s*\(|\bopen\s*\([^)]*['"`][wax+]|(?:fs\.promises|fsp)\s*\.\s*(?:writeFile|appendFile|unlink|rm|rmdir|rename|copyFile|mkdir|chmod|chown|truncate)\s*\(/i;

const LEAD_EVAL_SHELL_CALL_RE =
  /\b(?:sh|exec|execSync|execFile|execFileSync|spawn|spawnSync)\s*\(|\bBun\.spawn(?:Sync)?\s*\(|(?:^|[^\w$])\$\s*`/i;

function extractEvalShellCommands(code: string): {
  readonly commands: readonly string[];
  readonly hasDynamicCall: boolean;
} {
  const commands: string[] = [];
  let hasDynamicCall = false;

  const callRe = /\b(?:sh|exec|execSync|execFile|execFileSync|spawn|spawnSync|Bun\.spawn|Bun\.spawnSync)\s*\(([^)]*)\)/g;
  let m: RegExpExecArray | null = callRe.exec(code);
  while (m) {
    const inner = (m[1] ?? "").trim();
    const lit = /^(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|`((?:\\.|[^`\\])*)`)/.exec(inner);
    if (lit) {
      const val = (lit[1] ?? lit[2] ?? lit[3] ?? "").trim();
      if (val.includes("${")) {
        hasDynamicCall = true;
      } else if (val) {
        commands.push(val);
      }
    } else {
      hasDynamicCall = true;
    }
    m = callRe.exec(code);
  }

  const tplRe = /(?:^|[^\w$])\$\s*`((?:\\.|[^`\\])*)`/g;
  let tm: RegExpExecArray | null = tplRe.exec(code);
  while (tm) {
    const val = (tm[1] ?? "").trim();
    if (val.includes("${")) {
      hasDynamicCall = true;
    } else if (val) {
      commands.push(val);
    }
    tm = tplRe.exec(code);
  }

  return { commands, hasDynamicCall };
}

function extractEvalWriteTargets(code: string): readonly string[] | null {
  const targets: string[] = [];
  const writeCallRe =
    /\b(?:writeFileSync|writeFile|appendFileSync|appendFile|unlinkSync|unlink|rmSync|rmdirSync|rmdir|renameSync|rename|copyFileSync|copyFile|mkdirSync|mkdir|createWriteStream|outputFile|outputFileSync|Bun\.write|open)\s*\(\s*(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|`((?:\\.|[^`\\])*)`)/g;
  let m: RegExpExecArray | null = writeCallRe.exec(code);
  while (m) {
    const val = (m[1] ?? m[2] ?? m[3] ?? "").trim();
    if (!val || val.includes("${")) return null;
    targets.push(val);
    m = writeCallRe.exec(code);
  }
  return targets.length > 0 ? targets : null;
}

function checkLeadEvalCode(
  code: string,
  cwd: string,
  allowList: readonly string[],
  isEn = true,
  unlockHint?: string,
): HookVerdict {
  if (!code.trim()) return { allow: true };

  if (LEAD_EVAL_SHELL_CALL_RE.test(code)) {
    const { commands, hasDynamicCall } = extractEvalShellCommands(code);
    if (hasDynamicCall || commands.length === 0) {
      return {
        allow: false,
        reason: isEn
          ? `Team lead guard blocked dynamic shell execution inside \`eval\` while team mode is on. Delegate workspace mutations to a teammate via \`task\`. ${unlockHint ?? "User-only switch (do NOT execute via bash yourself): ask the user to toggle in the UI or run `mira team guard off --session <id>` in their terminal."}`
          : `团队主控护栏已拦截团队模式下 \`eval\` 中的动态 shell 执行。请通过 \`task\` 将工作区修改委派给队员。${unlockHint ?? "用户专属开关（代理切勿自行通过 bash 执行）：请提示用户在界面切换，或由用户在终端运行 `mira team guard off --session <id>`。"}`,
      };
    }
    for (const shCmd of commands) {
      const verdict = checkLeadBashCommand(shCmd, cwd, allowList, isEn, unlockHint);
      if (!verdict.allow) {
        return {
          allow: false,
          reason:
            verdict.reason ??
            (isEn
              ? `Team lead guard blocked mutating \`eval\` shell call (\`sh()\`) while team mode is on. Delegate workspace mutations to a teammate via \`task\`.`
              : `团队主控护栏已拦截团队模式下 \`eval\` 中的修改类 shell 调用（\`sh()\`）。请通过 \`task\` 将工作区修改委派给队员。`),
        };
      }
    }
  }

  if (LEAD_EVAL_FS_MUTATION_RE.test(code)) {
    const targets = extractEvalWriteTargets(code);
    if (!targets?.every((t) => isAllowedTarget(t, cwd, allowList))) {
      return {
        allow: false,
        reason: isEn
          ? `Team lead guard blocked file mutation via \`eval\` while team mode is on. Delegate file edits to a teammate via \`task\`. ${unlockHint ?? "User-only switch (do NOT execute via bash yourself): ask the user to toggle in the UI or run `mira team guard off --session <id>` in their terminal."}`
          : `团队主控护栏已拦截团队模式下通过 \`eval\` 修改文件。请通过 \`task\` 将文件修改委派给队员。${unlockHint ?? "用户专属开关（代理切勿自行通过 bash 执行）：请提示用户在界面切换，或由用户在终端运行 `mira team guard off --session <id>`。"}`,
      };
    }
  }

  return { allow: true };
}

function extractWriteTargets(
  toolName: string,
  args: Readonly<Record<string, unknown>> | undefined,
): readonly string[] {
  if (!args) return [];
  const targets: string[] = [];
  if (typeof args.path === "string" && args.path.trim()) {
    targets.push(args.path.trim());
  }
  if (toolName === "edit" && typeof args.patch === "string") {
    const re = /^\[([^\]#]+)(?:#[a-zA-Z0-9]+)?\]/gm;
    let m: RegExpExecArray | null = re.exec(args.patch);
    while (m) {
      if (m[1]?.trim()) targets.push(m[1].trim());
      m = re.exec(args.patch);
    }
  }
  return targets;
}

function matchLeadPathAlwaysPrefix(
  targetPath: string,
  cwd: string,
  prefixes: readonly string[],
): string | undefined {
  const trimmed = targetPath.trim();
  if (!trimmed || /^(agent|history|proc|team):\/\//i.test(trimmed)) return undefined;
  const resolvedCwd = path.resolve(cwd);
  const resolvedAbs = path.resolve(resolvedCwd, trimmed);
  const normalizedRel = path.relative(resolvedCwd, resolvedAbs).replace(/\\/g, "/");
  if (!normalizedRel || normalizedRel.startsWith("..") || path.isAbsolute(normalizedRel)) {
    return undefined;
  }
  for (const raw of prefixes) {
    const clean = raw.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
    if (!clean) continue;
    if (normalizedRel === clean || normalizedRel.startsWith(`${clean}/`)) {
      return clean;
    }
  }
  return undefined;
}

function extractLeadAlwaysTargets(
  toolName: string,
  args: Readonly<Record<string, unknown>> | undefined,
  command?: string,
): readonly string[] {
  if (toolName === "write" || toolName === "edit" || toolName === "ast_edit") {
    return extractWriteTargets(toolName, args);
  }
  if (toolName === "read") {
    return typeof args?.path === "string" && args.path.trim() ? [args.path.trim()] : [];
  }
  if (toolName === "grep" || toolName === "glob") {
    const out: string[] = [];
    // grep `pattern` is a regex, not a path; glob `pattern` is a path glob.
    const keys = toolName === "grep" ? (["path", "dir", "cwd"] as const) : (["path", "dir", "cwd", "pattern"] as const);
    for (const key of keys) {
      const val = args?.[key];
      if (typeof val === "string" && val.trim()) {
        out.push(val.trim());
      }
    }
    return out;
  }
  if (toolName === "bash") {
    const cmd = typeof args?.command === "string" ? args.command : command ?? "";
    if (!cmd.trim()) return [];
    return shellAnalysis(cmd).text
      .split(/[\s"'`;&|()<>]+/)
      .map((t) => t.trim())
      .filter((t) => t.length > 0 && !t.startsWith("-"));
  }
  return [];
}

export class TeamModeService {
  private readonly kernel: Kernel;
  private readonly records = new Map<string, PersistedTeamModeRecord>();
  private readonly plans = new Map<string, TeamPlanManifest>();
  private readonly sizingHints = new Map<string, TeamSizingSuggestion>();
  private readonly syncFallbackHintIds = new Set<string>();
  private readonly leadStateSnapshots = new Map<string, string>();
  private readonly contextTokensBySession = new Map<string, number>();
  private readonly contextWindowWarming = new Set<string>();
  private readonly contextWindowCache = new Map<
    string,
    { readonly at: number; readonly value: number | undefined }
  >();
  private readonly passedGatesBySession = new Map<string, Set<string>>();
  private readonly rigorRaisedBySession = new Map<string, TeamRigorLevel>();
  private readonly rigorOverrideBySession = new Map<string, TeamRigorOverride>();
  private readonly rigorPredictionBySession = new Map<string, SessionRigorPrediction>();
  private readonly explicitShapeBySession = new Map<string, TeamShape>();
  private readonly briefsBySession = new Map<string, TeamPlanBriefEntry[]>();
  private readonly unsubs: Unsubscribe[] = [];

  constructor(kernel: Kernel) {
    this.kernel = kernel;

    // Register T10 lead guard hook idempotently
    const existingHooks = kernel.contributions.getAll<{ readonly id?: string }>(
      HOOK_EXTENSION_POINT,
    );
    if (!existingHooks.some((h) => h?.id === LEAD_GUARD_HOOK_ID)) {
      kernel.contributions.add(
        HOOK_EXTENSION_POINT,
        this.createLeadGuardHook(),
        "core",
      );
    }

    this.subscribeEvents();
  }

  dispose(): void {
    for (const unsub of this.unsubs) {
      unsub();
    }
    this.unsubs.length = 0;
  }

  private readonly workspaceDiffCache = new Map<
    string,
    { readonly at: number; readonly value: { readonly files: readonly string[]; readonly patch: string } }
  >();
  private readonly inflightWorkspaceDiff = new Map<
    string,
    Promise<{ readonly files: readonly string[]; readonly patch: string }>
  >();

  private getStore(): Store | undefined {
    return this.kernel.services.tryGet<Store>("store");
  }

  private getLayeredConfig(): LayeredConfigService | undefined {
    return this.kernel.services.tryGet<LayeredConfigService>("config.layered");
  }

  private getPrompts(): PromptTemplateRegistry | undefined {
    return this.kernel.services.tryGet<PromptTemplateRegistry>("prompts.registry");
  }

  private getSessions(): SessionService | undefined {
    return this.kernel.services.tryGet<SessionService>("sessions");
  }

  private getAgents(): AgentService | undefined {
    return this.kernel.services.tryGet<AgentService>("agents");
  }

  private getModels(): ModelService | undefined {
    return this.kernel.services.tryGet<ModelService>("models");
  }

  private getGit(): GitService | undefined {
    return this.kernel.services.tryGet<GitService>("git");
  }

  private getInbox(): SessionInboxService | undefined {
    return this.kernel.services.tryGet<SessionInboxService>("inbox");
  }

  private invalidateLeadStateCache(sessionId?: string): void {
    if (!sessionId) {
      this.leadStateSnapshots.clear();
      return;
    }
    const rootId = this.resolveRootSessionId(sessionId) || sessionId.trim();
    if (rootId) {
      this.leadStateSnapshots.delete(rootId);
    }
    this.leadStateSnapshots.delete(sessionId);
  }

  private subscribeEvents(): void {
    this.unsubs.push(
      this.kernel.events.on("config.updated", () => {
        this.invalidateLeadStateCache();
        // Sizing depends on `team.flow.escalate`; recompute on next turn.
        this.sizingHints.clear();
        this.syncFallbackHintIds.clear();
      }),
    );
    this.unsubs.push(
      this.kernel.events.on("model.updated", () => {
        this.invalidateLeadStateCache();
      }),
    );
    // Evict per-session in-memory state once a session is archived or disposed.
    this.unsubs.push(
      this.kernel.events.on<{
        readonly id?: string;
        readonly archived?: boolean;
        readonly status?: string;
      }>("session.updated", (summary) => {
        const sid = summary?.id;
        if (!sid) return;
        if (summary.archived || summary.status === "disposed") {
          this.records.delete(sid);
          this.plans.delete(sid);
          this.sizingHints.delete(sid);
          this.syncFallbackHintIds.delete(sid);
          this.leadStateSnapshots.delete(sid);
          this.contextTokensBySession.delete(sid);
          this.contextWindowWarming.delete(sid);
          this.passedGatesBySession.delete(sid);
          this.rigorRaisedBySession.delete(sid);
          this.rigorOverrideBySession.delete(sid);
          this.rigorPredictionBySession.delete(sid);
          this.explicitShapeBySession.delete(sid);
          this.briefsBySession.delete(sid);
        }
      }),
    );
    // Track actual latest-turn context tokens + handle approvalRouting=lead
    this.unsubs.push(
      this.kernel.events.on<SessionRuntimeEventPayload>(
        SESSION_EVENT_TOPIC_NAME,
        (payload) => {
          if (!payload?.sessionId || !payload.event) return;
          if (payload.event.type === "usage") {
            const t = payload.event.tokens;
            const totalContext = resolveContextTokens(t, { includeOutput: true });
            this.contextTokensBySession.set(payload.sessionId, totalContext);
            // Pre-warm context window cache asynchronously (deduplicated + timeout-bounded)
            this.peekSessionContextWindow(payload.sessionId);
          } else if (payload.event.type === "approval.request") {
            void this.handleForwardedApprovalRouting(
              payload.sessionId,
              payload.event,
            );
          }
        },
      ),
    );

    this.unsubs.push(
      this.kernel.events.on<{ readonly sessionId?: string; readonly tokensAfter?: number }>(
        SESSION_COMPACTED_TOPIC_NAME,
        (payload) => {
          if (!payload?.sessionId) return;
          this.contextTokensBySession.set(
            payload.sessionId,
            typeof payload.tokensAfter === "number" && Number.isFinite(payload.tokensAfter)
              ? Math.max(0, payload.tokensAfter)
              : 0,
          );
        },
      ),
    );

    this.unsubs.push(
      this.kernel.events.on<{ readonly sessionId?: string; readonly freedTokens?: number }>(
        SESSION_SHAKEN_TOPIC_NAME,
        (payload) => {
          if (!payload?.sessionId) return;
          const prev = this.contextTokensBySession.get(payload.sessionId) ?? 0;
          if (typeof payload.freedTokens === "number" && Number.isFinite(payload.freedTokens)) {
            this.contextTokensBySession.set(
              payload.sessionId,
              Math.max(0, prev - payload.freedTokens),
            );
          }
        },
      ),
    );

    // Wire evaluateAutoMode on agent dispatch/status changes.
    // Deduplicate by (status, assignment, changedFiles) so routine 5s subagent streaming
    // heartbeats (`lastActivityAt` / `thinkingSummary`) do not spawn `git diff` subprocesses.
    const lastAgentEscalationSig = new Map<string, string>();
    this.unsubs.push(
      this.kernel.events.on<AgentRecord>(AGENT_UPDATED_TOPIC_NAME, (agent) => {
        if (!agent?.parentSessionId || agent.parentSessionId === "default") return;
        const texts: string[] = [];
        if (agent.assignment) texts.push(agent.assignment);
        let changedSig = "";
        if (agent.isolation && typeof agent.isolation === "object") {
          const changed = (agent.isolation as { changedFiles?: readonly string[] }).changedFiles;
          if (Array.isArray(changed)) {
            texts.push(...changed);
            changedSig = changed.join("\0");
          }
        }
        const nextSig = `${agent.status}\0${agent.assignment ?? ""}\0${changedSig}`;
        if (lastAgentEscalationSig.get(agent.id) === nextSig) {
          return;
        }
        if (lastAgentEscalationSig.size >= 1024) {
          const oldest = lastAgentEscalationSig.keys().next().value;
          if (oldest !== undefined) {
            lastAgentEscalationSig.delete(oldest);
          }
        }
        lastAgentEscalationSig.set(agent.id, nextSig);
        void this.evaluateAutoMode(agent.parentSessionId);
      }),
    );

    // Clear workspace diff cache and re-evaluate auto team mode when git checkout/diff changes
    this.unsubs.push(
      this.kernel.events.on<{ readonly cwd?: string }>(GIT_UPDATED_TOPIC_NAME, (payload) => {
        if (!payload?.cwd) {
          this.workspaceDiffCache.clear();
          return;
        }
        const targetCwd = path.resolve(payload.cwd);
        this.workspaceDiffCache.delete(targetCwd);
        const { team } = this.resolveTeamConfig(targetCwd);
        if (!team || team.enabled === false || team.flow.team !== "auto") {
          return;
        }
        const sessions = this.getSessions()?.listSessions?.({ rootsOnly: true }) ?? [];
        for (const sess of sessions) {
          if (sess.parentSessionId || sess.archived || sess.status === "disposed") continue;
          if (path.resolve(sess.cwd) === targetCwd) {
            void this.evaluateAutoMode(sess.id, targetCwd);
          }
        }
      }),
    );
  }

  private async handleForwardedApprovalRouting(
    parentSessionId: string,
    event: Extract<SessionRuntimeEventPayload["event"], { readonly type: "approval.request" }>,
  ): Promise<void> {
    const detail =
      event.detail && typeof event.detail === "object" && !Array.isArray(event.detail)
        ? (event.detail as Record<string, unknown>)
        : undefined;
    if (!detail || typeof detail.sourceAgentId !== "string") {
      return; // Not a forwarded subagent approval
    }
    if (detail.dangerous === true || detail.forceUserApproval === true) {
      return; // High-risk approvals always go to human user
    }
    const commandText =
      typeof detail.command === "string"
        ? detail.command
        : typeof detail.input === "object" &&
            detail.input !== null &&
            typeof (detail.input as Record<string, unknown>).command === "string"
          ? String((detail.input as Record<string, unknown>).command)
          : "";
    if (matchesDangerousCommand(`${event.action} ${shellAnalysis(commandText).text}`)) {
      return; // High-risk approvals always go to human user
    }

    const cwd = this.resolveSessionCwd(parentSessionId);
    const { team } = this.resolveTeamConfig(cwd);
    if (team?.approvalRouting !== "lead") {
      return;
    }

    const inbox = this.getInbox();
    if (!inbox) return;

    const agentId = detail.sourceAgentId;
    const agentName =
      typeof detail.sourceAgentName === "string" ? detail.sourceAgentName : agentId;
    const agentRole =
      typeof detail.sourceAgentRole === "string" ? detail.sourceAgentRole : "agent";

    try {
      await inbox.enqueue({
        sessionId: parentSessionId,
        kind: "agent.message",
        sourceId: event.id,
        payload: {
          type: "approval.request",
          approvalId: event.id,
          agentId,
          agentName,
          role: agentRole,
          action: event.action,
          detail,
          childSessionId:
            typeof detail.childSessionId === "string" ? detail.childSessionId : undefined,
          routing: "lead",
          summary: `Subagent "${agentName}" (${agentRole}) requests approval for "${event.action}". Decide as lead (approve or deny).`,
        },
      });
      this.kernel.events.emit(TEAM_APPROVAL_ROUTED_TOPIC, {
        parentSessionId,
        approvalId: event.id,
        agentId,
        agentName,
        action: event.action,
        routing: "lead",
      });
    } catch {
      // Best-effort inbox enqueue
    }
  }

  async hydrateFromStore(): Promise<void> {
    const store = this.getStore();
    if (!store) return;
    const hydratedSessionIds: string[] = [];
    if (typeof store.kv.listEntries === "function") {
      const entries =
        await store.kv.listEntries<PersistedTeamModeRecord>(TEAM_MODE_KV_PREFIX);
      for (const { value: saved } of entries) {
        if (saved && typeof saved.sessionId === "string") {
          this.records.set(saved.sessionId, saved);
          hydratedSessionIds.push(saved.sessionId);
        }
      }
      const planEntries =
        await store.kv.listEntries<TeamPlanManifest>(TEAM_PLAN_KV_PREFIX);
      for (const { value: savedPlan } of planEntries) {
        if (
          savedPlan &&
          typeof savedPlan.sessionId === "string" &&
          savedPlan.version === 1
        ) {
          this.plans.set(savedPlan.sessionId, savedPlan);
        }
      }
      const rigorEntries =
        await store.kv.listEntries<PersistedTeamRigorRecord>(TEAM_RIGOR_KV_PREFIX);
      for (const { value: savedRigor } of rigorEntries) {
        this.applyHydratedRigorRecord(savedRigor);
      }
    } else {
      const keys = await store.kv.list(TEAM_MODE_KV_PREFIX);
      for (const k of keys) {
        const saved = await store.kv.get<PersistedTeamModeRecord>(k);
        if (saved && typeof saved.sessionId === "string") {
          this.records.set(saved.sessionId, saved);
          hydratedSessionIds.push(saved.sessionId);
        }
      }
      const planKeys = await store.kv.list(TEAM_PLAN_KV_PREFIX);
      for (const k of planKeys) {
        const savedPlan = await store.kv.get<TeamPlanManifest>(k);
        if (
          savedPlan &&
          typeof savedPlan.sessionId === "string" &&
          savedPlan.version === 1
        ) {
          this.plans.set(savedPlan.sessionId, savedPlan);
        }
      }
      const rigorKeys = await store.kv.list(TEAM_RIGOR_KV_PREFIX);
      for (const k of rigorKeys) {
        const savedRigor = await store.kv.get<PersistedTeamRigorRecord>(k);
        this.applyHydratedRigorRecord(savedRigor);
      }
    }
    const sessions = this.getSessions();
    if (sessions) {
      for (const sid of hydratedSessionIds) {
        sessions.notifySessionUpdated?.(sid);
      }
    }
  }

  private applyHydratedRigorRecord(saved: PersistedTeamRigorRecord | undefined): void {
    if (!saved || typeof saved.sessionId !== "string" || !saved.sessionId.trim()) return;
    if (saved.raised === "self" || saved.raised === "standard" || saved.raised === "strict") {
      this.rigorRaisedBySession.set(saved.sessionId, saved.raised);
    }
    if (
      saved.override &&
      typeof saved.override.headSha === "string" &&
      (saved.override.to === "self" ||
        saved.override.to === "standard" ||
        saved.override.to === "strict")
    ) {
      this.rigorOverrideBySession.set(saved.sessionId, saved.override);
    }
    if (
      saved.prediction &&
      (saved.prediction.level === "self" ||
        saved.prediction.level === "standard" ||
        saved.prediction.level === "strict") &&
      Array.isArray(saved.prediction.reasons)
    ) {
      this.rigorPredictionBySession.set(saved.sessionId, saved.prediction);
    }
  }

  private persistRigorRecord(rootId: string): void {
    if (!rootId || rootId === "default") return;
    const store = this.getStore();
    if (!store?.kv) return;
    const raised = this.rigorRaisedBySession.get(rootId);
    const override = this.rigorOverrideBySession.get(rootId);
    const prediction = this.rigorPredictionBySession.get(rootId);
    const rec: PersistedTeamRigorRecord = {
      sessionId: rootId,
      ...(raised ? { raised } : {}),
      ...(override ? { override } : {}),
      ...(prediction ? { prediction } : {}),
      updatedAt: Date.now(),
    };
    void store.kv.set(`${TEAM_RIGOR_KV_PREFIX}${rootId}`, rec).catch(() => {});
  }

  private async persistRecord(rec: PersistedTeamModeRecord): Promise<void> {
    this.records.set(rec.sessionId, rec);
    const store = this.getStore();
    if (store) {
      await store.kv.set(`${TEAM_MODE_KV_PREFIX}${rec.sessionId}`, rec);
    }
  }

  private resolveSessionCwd(sessionId?: string, cwdOverride?: string): string {
    const expandHome = (raw: string): string => {
      const trimmed = raw.trim();
      if (trimmed === "~") return os.homedir();
      if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
        return path.resolve(os.homedir(), trimmed.slice(2));
      }
      return path.resolve(trimmed);
    };
    if (cwdOverride?.trim()) return expandHome(cwdOverride);
    if (sessionId) {
      const s = this.getSessions()?.getSession(sessionId);
      if (s?.cwd) return expandHome(s.cwd);
    }
    return process.cwd();
  }

  private resolveTeamConfig(cwd?: string): {
    readonly team?: TeamConfig;
    readonly configErrors: readonly string[];
  } {
    const layered = this.getLayeredConfig();
    if (!layered) {
      return { configErrors: [] };
    }
    const resolved = layered.getSnapshot(cwd);
    const errors = resolved.diagnostics
      .filter((d) => d.key.startsWith("team") || d.filePath?.includes("guard.yml"))
      .map((d) => `${d.key}: ${d.reason}${d.filePath ? ` (${d.filePath})` : ""}`);
    return { team: resolved.config.team, configErrors: errors };
  }

  /**
   * Returns whether team functionality is enabled for the given workspace (`team.enabled`).
   */
  isTeamEnabled(cwd?: string): boolean {
    const { team } = this.resolveTeamConfig(cwd);
    return team?.enabled !== false;
  }

  /**
   * Returns the list of team tools that should be hidden/disabled when `team.enabled=false`.
   */
  getDisabledTeamTools(cwd?: string): readonly string[] {
    return this.isTeamEnabled(cwd) ? [] : [...TEAM_TOOLS];
  }

  /**
   * Marks a named guard gate as passed for a session.
   */
  passGuardGate(sessionId: string, gateName: string): void {
    let set = this.passedGatesBySession.get(sessionId);
    if (!set) {
      set = new Set<string>();
      this.passedGatesBySession.set(sessionId, set);
    }
    set.add(gateName.trim().toLowerCase());
  }

  resetGuardGates(sessionId: string): void {
    this.passedGatesBySession.delete(sessionId);
  }

  /**
   * Synchronous, I/O-free context-window lookup for the lead guard hot path.
   * Returns the session-reported or cached window; on a miss or expiry it warms
   * the cache in the background (with an independent timeout) and falls back to
   * `FALLBACK_CONTEXT_WINDOW` so percentage `contextGate` is never silently skipped
   * and `models.listModels()` never stalls `evaluateLeadGuard`.
   */
  private peekSessionContextWindow(sessionId: string): number {
    const session = this.getSessions()?.getSession(sessionId) as
      | {
          readonly model?: { readonly id: string; readonly provider?: string };
          readonly contextWindow?: number;
        }
      | undefined;
    if (typeof session?.contextWindow === "number" && session.contextWindow > 0) {
      return session.contextWindow;
    }
    const key = `${session?.model?.provider ?? ""}/${session?.model?.id ?? ""}`;
    const cached = this.contextWindowCache.get(key);
    if (cached && Date.now() - cached.at < CONTEXT_WINDOW_CACHE_TTL_MS) {
      return cached.value ?? FALLBACK_CONTEXT_WINDOW;
    }
    this.warmSessionContextWindow(sessionId, key);
    return cached?.value ?? FALLBACK_CONTEXT_WINDOW;
  }

  private warmSessionContextWindow(sessionId: string, key: string): void {
    if (this.contextWindowWarming.has(key)) return;
    this.contextWindowWarming.add(key);
    let timer: NodeJS.Timeout | undefined;
    const timeoutPromise = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), CONTEXT_WINDOW_WARM_TIMEOUT_MS);
      timer.unref?.();
    });
    void Promise.race([
      this.resolveSessionContextWindow(sessionId).then(() => "done" as const),
      timeoutPromise,
    ])
      .then((outcome) => {
        if (outcome === "timeout") {
          this.contextWindowCache.set(key, { at: Date.now(), value: undefined });
        }
      })
      .catch(() => undefined)
      .finally(() => {
        clearTimeout(timer);
        this.contextWindowWarming.delete(key);
      });
  }

  private async resolveSessionContextWindow(sessionId: string): Promise<number | undefined> {
    const session = this.getSessions()?.getSession(sessionId) as
      | {
          readonly model?: { readonly id: string; readonly provider?: string };
          readonly contextWindow?: number;
        }
      | undefined;
    if (typeof session?.contextWindow === "number" && session.contextWindow > 0) {
      return session.contextWindow;
    }
    const key = `${session?.model?.provider ?? ""}/${session?.model?.id ?? ""}`;
    const cached = this.contextWindowCache.get(key);
    if (cached && Date.now() - cached.at < CONTEXT_WINDOW_CACHE_TTL_MS) {
      return cached.value;
    }
    const models = this.getModels();
    if (!models) return undefined;
    try {
      const list = await models.listModels?.();
      if (session?.model && Array.isArray(list)) {
        const matched = list.find(
          (m) =>
            m.id === session.model!.id &&
            (!session.model!.provider || m.provider === session.model!.provider),
        );
        if (matched?.contextWindow && matched.contextWindow > 0) {
          this.contextWindowCache.set(key, { at: Date.now(), value: matched.contextWindow });
          return matched.contextWindow;
        }
      }
      const tiers = await models.getTiers?.();
      const defaultTier = tiers?.find((t) => t.tier === "default");
      if (defaultTier?.model?.contextWindow && defaultTier.model.contextWindow > 0) {
        this.contextWindowCache.set(key, {
          at: Date.now(),
          value: defaultTier.model.contextWindow,
        });
        return defaultTier.model.contextWindow;
      }
    } catch {
      // Ignore model lookup errors
    }
    this.contextWindowCache.set(key, { at: Date.now(), value: undefined });
    return undefined;
  }

  private resolveProjectDefaultTeam(
    cwd: string,
    team: TeamConfig | undefined,
  ): {
    readonly defaultOn: boolean;
    readonly defaultTier?: TeamTierValue;
  } {
    const cfgFlowTeam = team?.flow.team ?? "off";
    if (cfgFlowTeam === "on") {
      return { defaultOn: true };
    }
    const profile = this.getTeamProfile(cwd);
    if (profile.content) {
      const parsed = parseTeamProfileDefaults(profile.content);
      if (parsed.team === "on") {
        return { defaultOn: true };
      }
    }
    return { defaultOn: false };
  }

  /**
   * Project-level default for new sessions in `cwd`: ignores any
   * per-session record so the composer can show "Project default" before a session exists.
   */
  getProjectDefaultStatus(cwd: string): TeamModeState {
    const { team, configErrors } = this.resolveTeamConfig(cwd);
    const projectDefault = this.resolveProjectDefaultTeam(cwd, team);
    const enabled = team?.enabled !== false;
    const on = enabled && projectDefault.defaultOn;
    return {
      sessionId: "default",
      mode: on ? "on" : "off",
      tier: team?.rigor.default === "strict" ? "full" : "light",
      guardEnabled: enabled && (team?.guard.enabled ?? true),
      manualOverride: false,
      userLocked: false,
      source: on ? "project" : "default",
      configErrors,
      updatedAt: Date.now(),
    };
  }

  getStatus(
    sessionId = "default",
    cwdOverride?: string,
    cwdCache?: Map<
      string,
      {
        readonly team: TeamConfig | undefined;
        readonly configErrors: readonly string[];
        readonly projectDefault: {
          readonly defaultOn: boolean;
          readonly defaultTier?: TeamTierValue;
        };
      }
    >,
  ): TeamModeState {
    const cwd = this.resolveSessionCwd(sessionId, cwdOverride);
    let cwdEntry = cwdCache?.get(cwd);
    if (!cwdEntry) {
      const { team, configErrors } = this.resolveTeamConfig(cwd);
      const projectDefault =
        team?.enabled === false
          ? { defaultOn: false }
          : this.resolveProjectDefaultTeam(cwd, team);
      cwdEntry = { team, configErrors, projectDefault };
      cwdCache?.set(cwd, cwdEntry);
    }
    const { team, configErrors, projectDefault } = cwdEntry;
    const saved = this.records.get(sessionId);

    if (team?.enabled === false) {
      return {
        sessionId,
        mode: "off",
        tier: "light",
        guardEnabled: false,
        manualOverride: false,
        userLocked: false,
        source: "default",
        configErrors,
        updatedAt: saved?.updatedAt ?? Date.now(),
      };
    }

    const cfgGuardEnabled = team?.guard.enabled ?? true;

    const mode: TeamModeValue =
      saved?.mode ?? (projectDefault.defaultOn ? "on" : "off");
    const tier: TeamTierValue =
      saved?.tier ?? (team?.rigor.default === "strict" ? "full" : "light");
    const guardEnabled = saved?.guardEnabled ?? cfgGuardEnabled;
    const userLocked = saved?.userLocked === true;
    const source: TeamModeSource =
      saved?.source ??
      (saved?.mode
        ? saved.manualOverride
          ? "user"
          : "auto"
        : projectDefault.defaultOn
          ? "project"
          : "default");

    return {
      sessionId,
      mode,
      tier,
      guardEnabled,
      manualOverride: saved?.manualOverride === true,
      userLocked,
      source,
      configErrors,
      ...(saved?.escalationReason ? { escalationReason: saved.escalationReason } : {}),
      updatedAt: saved?.updatedAt ?? Date.now(),
    };
  }

  isTeamModeOn(
    sessionId?: string,
    cwdOverride?: string,
    cwdConfigCache?: Map<string, { readonly enabled: boolean; readonly defaultOn: boolean }>,
  ): boolean {
    if (!sessionId) return false;
    const saved = this.records.get(sessionId);
    if (saved?.mode === "off") return false;
    const cwd = this.resolveSessionCwd(sessionId, cwdOverride);
    let cached = cwdConfigCache?.get(cwd);
    if (!cached) {
      const { team } = this.resolveTeamConfig(cwd);
      const projectDefault = this.resolveProjectDefaultTeam(cwd, team);
      cached = {
        enabled: team?.enabled !== false,
        defaultOn: projectDefault.defaultOn,
      };
      cwdConfigCache?.set(cwd, cached);
    }
    if (!cached.enabled) return false;
    return saved?.mode ? saved.mode === "on" : cached.defaultOn;
  }

  /**
   * Returns tool names that should be stripped from a lead session's tool surface
   * when team mode is active and lead guard is enabled, merged with the
   * project's `team.guard.tools`. Returns an empty set when team mode is off or guard
   * is disabled. `assumeOn` lets session creation compute the surface before the
   * session's own mode record exists.
   */
  getLeadStrippedTools(
    sessionId: string,
    cwdOverride?: string,
    options?: { readonly assumeOn?: boolean },
  ): ReadonlySet<string> {
    const status = this.getStatus(sessionId, cwdOverride);
    const on = options?.assumeOn === true || status.mode === "on";
    if (!on || !status.guardEnabled) {
      return new Set<string>();
    }
    const stripped = new Set<string>(LEAD_TEAM_MODE_WRITE_TOOLS);
    const cwd = this.resolveSessionCwd(sessionId, cwdOverride);
    const { team } = this.resolveTeamConfig(cwd);
    if (team?.guard.tools) {
      for (const [toolName, hint] of Object.entries(team.guard.tools)) {
        const clean = toolName.trim().toLowerCase();
        if (clean && typeof hint === "string" && hint.trim()) {
          stripped.add(clean);
        }
      }
    }
    return stripped;
  }

  /**
   * Persists ONLY explicitly provided override fields in KV so unoverridden fields
   * continue hot-reloading from LayeredConfigService.
   */
  async setMode(options: {
    readonly sessionId?: string;
    readonly mode?: TeamModeValue;
    readonly tier?: TeamTierValue;
    readonly manual?: boolean;
    readonly actor?: "user" | "lead" | "system";
    readonly userLocked?: boolean;
    readonly source?: TeamModeSource;
    readonly escalationReason?: string | null;
    readonly cwd?: string;
  }): Promise<TeamModeState> {
    const sessionId = options.sessionId?.trim() || "default";
    const prev = this.records.get(sessionId);
    const current = this.getStatus(sessionId, options.cwd);
    const now = Date.now();
    const actor = options.actor ?? "system";
    const isManual = options.manual !== undefined ? options.manual : true;

    if (actor === "lead" && options.mode === "off" && current.userLocked) {
      // Name the exact user-owned switches instead of leaving the lead
      // to retry the same blocked action or execute CLI unlocks via bash.
      const unlock = this.isEnglish()
        ? `User-only switch (do NOT execute via bash yourself): ask the user to toggle team mode in the UI, or have the user run \`mira session team off --session ${sessionId}\` (exit team mode) or \`mira team guard off --session ${sessionId}\` (keep team mode, disable only the lead guard) in their terminal. Issue/PR metadata writes (\`gh issue edit|comment|close\`) are already allowed for the lead.`
        : `用户专属开关（代理切勿自行通过 bash 执行）：请提示用户在界面切换团队模式，或由用户在终端运行 \`mira session team off --session ${sessionId}\`（退出团队模式）或 \`mira team guard off --session ${sessionId}\`（保留团队模式、仅关闭主控护栏）。Issue/PR 元数据写回（\`gh issue edit|comment|close\`）主控已可直接执行。`;
      throw new AppError(
        "TEAM_MODE_LOCKED",
        -32005,
        this.isEnglish()
          ? `Cannot turn team mode off: this session was explicitly locked by the user. ${unlock}`
          : `无法关闭团队模式：当前会话已由用户显式锁定为团队模式，主控不得自行关闭。${unlock}`,
        { sessionId, userLocked: true, source: current.source },
      );
    }

    const nextMode = options.mode !== undefined ? options.mode : prev?.mode;
    const nextTier = options.tier !== undefined ? options.tier : prev?.tier;
    const nextManualOverride =
      options.mode !== undefined
        ? isManual
        : prev?.manualOverride !== undefined
          ? prev.manualOverride
          : isManual;
    const nextManualTierOverride =
      options.tier !== undefined ? isManual : prev?.manualTierOverride;
    const nextEscalationReason =
      options.escalationReason === null
        ? undefined
        : options.escalationReason !== undefined
          ? options.escalationReason
          : prev?.escalationReason;

    let nextUserLocked: boolean | undefined = prev?.userLocked;
    if (options.userLocked !== undefined) {
      nextUserLocked = options.userLocked;
    } else if (actor === "user") {
      if (options.mode === "off") {
        nextUserLocked = false;
      } else if (options.mode === "on") {
        nextUserLocked = true;
      }
    } else if (options.mode === "off" && actor !== "lead") {
      nextUserLocked = false;
    }

    const nextSource: TeamModeSource | undefined =
      options.source ??
      (options.mode !== undefined
        ? actor === "lead"
          ? "lead"
          : actor === "user"
            ? "user"
            : isManual
              ? "user"
              : "auto"
        : prev?.source);

    const rec: PersistedTeamModeRecord = {
      sessionId,
      ...(nextMode !== undefined ? { mode: nextMode } : {}),
      ...(nextTier !== undefined ? { tier: nextTier } : {}),
      ...(prev?.guardEnabled !== undefined ? { guardEnabled: prev.guardEnabled } : {}),
      ...(nextManualOverride !== undefined ? { manualOverride: nextManualOverride } : {}),
      ...(nextManualTierOverride !== undefined
        ? { manualTierOverride: nextManualTierOverride }
        : {}),
      ...(nextUserLocked !== undefined ? { userLocked: nextUserLocked } : {}),
      ...(nextSource !== undefined ? { source: nextSource } : {}),
      ...(nextEscalationReason ? { escalationReason: nextEscalationReason } : {}),
      updatedAt: now,
    };
    await this.persistRecord(rec);
    this.invalidateLeadStateCache(sessionId);
    const state = this.getStatus(sessionId, options.cwd);
    if (state.mode === "off") {
      const rootId = this.resolveRootSessionId(sessionId) || sessionId;
      this.sizingHints.delete(rootId);
      this.sizingHints.delete(sessionId);
      this.syncFallbackHintIds.delete(rootId);
      this.syncFallbackHintIds.delete(sessionId);
    }
    this.kernel.events.emit(TEAM_MODE_UPDATED_TOPIC, state);
    this.getSessions()?.notifySessionUpdated?.(sessionId);
    return state;
  }

  async setGuard(options: {
    readonly sessionId?: string;
    readonly enabled: boolean;
    readonly cwd?: string;
  }): Promise<TeamModeState> {
    const sessionId = options.sessionId?.trim() || "default";
    const prev = this.records.get(sessionId);
    const rec: PersistedTeamModeRecord = {
      sessionId,
      ...(prev?.mode !== undefined ? { mode: prev.mode } : {}),
      ...(prev?.tier !== undefined ? { tier: prev.tier } : {}),
      guardEnabled: options.enabled,
      ...(prev?.manualOverride !== undefined
        ? { manualOverride: prev.manualOverride }
        : {}),
      ...(prev?.manualTierOverride !== undefined
        ? { manualTierOverride: prev.manualTierOverride }
        : {}),
      ...(prev?.userLocked !== undefined ? { userLocked: prev.userLocked } : {}),
      ...(prev?.source !== undefined ? { source: prev.source } : {}),
      ...(prev?.escalationReason ? { escalationReason: prev.escalationReason } : {}),
      updatedAt: Date.now(),
    };
    await this.persistRecord(rec);
    this.invalidateLeadStateCache(sessionId);
    const state = this.getStatus(sessionId, options.cwd);
    if (state.mode === "off") {
      const rootId = this.resolveRootSessionId(sessionId) || sessionId;
      this.sizingHints.delete(rootId);
      this.sizingHints.delete(sessionId);
      this.syncFallbackHintIds.delete(rootId);
      this.syncFallbackHintIds.delete(sessionId);
    }
    this.kernel.events.emit(TEAM_MODE_UPDATED_TOPIC, state);
    this.getSessions()?.notifySessionUpdated?.(sessionId);
    return state;
  }

  private async inspectWorkspaceGitDiff(
    cwd: string,
  ): Promise<{ readonly files: readonly string[]; readonly patch: string }> {
    const resolvedCwd = path.resolve(cwd);
    const now = Date.now();
    const cached = this.workspaceDiffCache.get(resolvedCwd);
    if (cached && now - cached.at < 2_500) {
      return cached.value;
    }
    const inflight = this.inflightWorkspaceDiff.get(resolvedCwd);
    if (inflight) {
      return inflight;
    }

    const task = (async (): Promise<{
      readonly files: readonly string[];
      readonly patch: string;
    }> => {
      try {
        const gitEntry = path.join(resolvedCwd, ".git");
        if (!fs.existsSync(gitEntry)) {
          return { files: [], patch: "" };
        }
        // Fast 1-process cleanliness + path check instead of 13-process staged/unstaged full diff
        const statusRes = await execFileAsync(
          "git",
          ["-C", resolvedCwd, "status", "--porcelain=v1", "-uall"],
          { encoding: "utf8", maxBuffer: 2 * 1024 * 1024 },
        ).catch(() => ({ stdout: "" }));
        if (!statusRes.stdout.trim()) {
          return { files: [], patch: "" };
        }
        const files: string[] = [];
        for (const rawLine of statusRes.stdout.split(/\r?\n/)) {
          if (rawLine.length < 4) continue;
          let filePart = rawLine.slice(3).trim();
          const renameIdx = filePart.indexOf(" -> ");
          if (renameIdx !== -1) {
            filePart = filePart.slice(renameIdx + 4).trim();
          }
          if (filePart.startsWith('"') && filePart.endsWith('"')) {
            filePart = filePart.slice(1, -1);
          }
          if (filePart) files.push(filePart);
        }
        const patchRes = await execFileAsync(
          "git",
          ["-C", resolvedCwd, "diff", "HEAD"],
          { encoding: "utf8", maxBuffer: 2 * 1024 * 1024 },
        ).catch(() => ({ stdout: "" }));
        return { files, patch: patchRes.stdout ?? "" };
      } catch {
        return { files: [], patch: "" };
      }
    })()
      .then((value) => {
        if (this.workspaceDiffCache.size >= 128) {
          const oldest = this.workspaceDiffCache.keys().next().value;
          if (oldest !== undefined) this.workspaceDiffCache.delete(oldest);
        }
        this.workspaceDiffCache.set(resolvedCwd, { at: Date.now(), value });
        return value;
      })
      .finally(() => {
        this.inflightWorkspaceDiff.delete(resolvedCwd);
      });

    this.inflightWorkspaceDiff.set(resolvedCwd, task);
    return task;
  }

  private countInFlightIssues(sessionId: string, cwd: string): number {
    const agents = this.getAgents()?.listAgents({ sessionId }) ?? [];
    const activeAgents = agents.filter(
      (a) =>
        a.status === "running" ||
        a.status === "queued" ||
        a.status === "waiting_approval",
    );
    let count = activeAgents.length;

    // Also count uncompleted items in active batch manifest (`temp/<workId>/batch.md`)
    const batch = this.getBatchManifest(sessionId, cwd);
    if (batch.found && batch.items && batch.items.length > 0) {
      const openItems = batch.items.filter((i) => !i.done).length;
      if (openItems > count) {
        count = openItems;
      }
    }
    return count;
  }

  /**
   * Evaluates `team.flow.team: auto`:
   * Auto-enters team mode when ≥ 2 in-flight issues/tasks exist and includes `full`-tier work;
   * auto-exits when in-flight count drops below 2. Locked for session once manually toggled.
   */
  async evaluateAutoMode(sessionId: string, cwdOverride?: string): Promise<TeamModeState> {
    const cwd = this.resolveSessionCwd(sessionId, cwdOverride);
    const { team } = this.resolveTeamConfig(cwd);
    const current = this.getStatus(sessionId, cwd);
    if (
      !team ||
      team.enabled === false ||
      team.flow.team !== "auto" ||
      current.manualOverride ||
      current.userLocked
    ) {
      return current;
    }

    const inFlightCount = this.countInFlightIssues(sessionId, cwd);

    if (inFlightCount >= 2 && current.mode === "off") {
      return this.setMode({ sessionId, mode: "on", manual: false, cwd });
    }
    if (inFlightCount < 2 && current.mode === "on") {
      return this.setMode({ sessionId, mode: "off", manual: false, cwd });
    }
    return current;
  }

  private resolveMiraHomeDir(): string {
    return this.getLayeredConfig()?.miraHomeDir ?? DEFAULT_MIRA_HOME_DIR;
  }

  private readonly teamProfileCache = new Map<
    string,
    {
      readonly checked: ReadonlyArray<{
        readonly filePath: string;
        readonly exists: boolean;
        readonly mtimeMs: number;
        readonly size: number;
      }>;
      readonly result: {
        readonly content: string;
        readonly source: "local" | "project" | "compat" | "global" | "none";
        readonly filePath: string;
        readonly hasLowerFallback: boolean;
      };
      checkedThisTick: boolean;
      checkedAt: number;
    }
  >();

  private invalidateTeamProfileCache(): void {
    this.teamProfileCache.clear();
  }

  getTeamProfile(cwd?: string): {
    readonly content: string;
    readonly source: "local" | "project" | "compat" | "global" | "none";
    readonly filePath: string;
    readonly hasLowerFallback: boolean;
  } {
    const miraHome = this.resolveMiraHomeDir();
    const resolvedCwd = cwd?.trim() ? path.resolve(cwd) : undefined;
    const cacheKey = `${miraHome}\0${resolvedCwd ?? ""}`;
    const cached = this.teamProfileCache.get(cacheKey);
    if (cached) {
      if (cached.checkedThisTick) {
        return cached.result;
      }
      const now = Date.now();
      const ttlMs = process.env.VITEST ? 0 : 2_000;
      if (ttlMs > 0 && now - cached.checkedAt < ttlMs) {
        return cached.result;
      }
      let matches = true;
      for (const entry of cached.checked) {
        let exists = false;
        let mtimeMs = 0;
        let size = 0;
        try {
          const st = fs.statSync(entry.filePath);
          if (st.isFile()) {
            exists = true;
            mtimeMs = st.mtimeMs;
            size = st.size;
          }
        } catch {
          // missing
        }
        if (
          exists !== entry.exists ||
          mtimeMs !== entry.mtimeMs ||
          size !== entry.size
        ) {
          matches = false;
          break;
        }
      }
      if (matches) {
        cached.checkedAt = now;
        cached.checkedThisTick = true;
        queueMicrotask(() => {
          cached.checkedThisTick = false;
        });
        return cached.result;
      }
    }

    const { team } = this.resolveTeamConfig(resolvedCwd);
    const compatEnabled =
      this.getLayeredConfig()?.getEffectiveConfig(resolvedCwd).compat.omp
        .enabled ?? false;

    const candidates: Array<{
      readonly source: "local" | "project" | "compat" | "global";
      readonly filePath: string;
    }> = [];

    if (resolvedCwd) {
      candidates.push({
        source: "local",
        filePath: externalProjectTeamProfilePath(resolvedCwd, miraHome),
      });
      const configuredRel = team?.profile ?? ".mira/team/profile.md";
      const configuredAbs = path.isAbsolute(configuredRel)
        ? configuredRel
        : path.resolve(resolvedCwd, configuredRel);
      const defaultProjectAbs = projectTeamProfilePath(resolvedCwd);
      candidates.push({
        source: "project",
        filePath: defaultProjectAbs,
      });
      if (
        path.resolve(configuredAbs) !== path.resolve(defaultProjectAbs) &&
        !configuredAbs.includes(`${path.sep}.omp${path.sep}`)
      ) {
        candidates.push({
          source: "project",
          filePath: configuredAbs,
        });
      }
      if (compatEnabled) {
        candidates.push({
          source: "compat",
          filePath: path.join(resolvedCwd, ".omp", "team", "profile.md"),
        });
      }
    }

    candidates.push({
      source: "global",
      filePath: globalTeamProfilePath(miraHome),
    });

    const checked: Array<{
      readonly filePath: string;
      readonly exists: boolean;
      readonly mtimeMs: number;
      readonly size: number;
    }> = [];
    const existing: Array<{
      readonly source: "local" | "project" | "compat" | "global";
      readonly filePath: string;
      readonly content: string;
    }> = [];
    for (const c of candidates) {
      try {
        const st = fs.statSync(c.filePath);
        if (st.isFile()) {
          checked.push({
            filePath: c.filePath,
            exists: true,
            mtimeMs: st.mtimeMs,
            size: st.size,
          });
          const text = fs.readFileSync(c.filePath, "utf8");
          if (text.trim().length > 0) {
            existing.push({ ...c, content: text });
          }
        } else {
          checked.push({ filePath: c.filePath, exists: false, mtimeMs: 0, size: 0 });
        }
      } catch {
        checked.push({ filePath: c.filePath, exists: false, mtimeMs: 0, size: 0 });
      }
    }

    const result =
      existing.length > 0
        ? {
            content: existing[0]!.content,
            source: existing[0]!.source,
            filePath: existing[0]!.filePath,
            hasLowerFallback: existing.length > 1,
          }
        : {
            content: "",
            source: "none" as const,
            filePath: resolvedCwd
              ? externalProjectTeamProfilePath(resolvedCwd, miraHome)
              : globalTeamProfilePath(miraHome),
            hasLowerFallback: false,
          };

    if (this.teamProfileCache.size >= 256) {
      const oldest = this.teamProfileCache.keys().next().value;
      if (oldest !== undefined) this.teamProfileCache.delete(oldest);
    }
    const cacheEntry = {
      checked,
      result,
      checkedThisTick: true,
      checkedAt: Date.now(),
    };
    this.teamProfileCache.set(cacheKey, cacheEntry);
    queueMicrotask(() => {
      cacheEntry.checkedThisTick = false;
    });
    return result;
  }

  setTeamProfile(params: {
    readonly content: string;
    readonly scope?: "global" | "project" | "local";
    readonly cwd?: string;
  }): {
    readonly ok: true;
    readonly content: string;
    readonly source: "local" | "project" | "compat" | "global" | "none";
    readonly filePath: string;
    readonly hasLowerFallback: boolean;
  } {
    const miraHome = this.resolveMiraHomeDir();
    const scope = params.scope ?? (params.cwd ? "local" : "global");
    let targetPath: string;
    if (scope === "global") {
      targetPath = globalTeamProfilePath(miraHome);
    } else {
      if (!params.cwd?.trim()) {
        throw new Error(`Scope "${scope}" requires "cwd"`);
      }
      const resolvedCwd = path.resolve(params.cwd);
      targetPath =
        scope === "project"
          ? projectTeamProfilePath(resolvedCwd)
          : externalProjectTeamProfilePath(resolvedCwd, miraHome);
    }
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    const tmpFile = `${targetPath}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmpFile, params.content, {
      encoding: "utf8",
      mode: scope === "project" ? 0o644 : 0o600,
    });
    fs.renameSync(tmpFile, targetPath);
    this.invalidateTeamProfileCache();
    const resolved = this.getTeamProfile(params.cwd);
    return { ok: true, ...resolved };
  }

  resetTeamProfile(params: {
    readonly scope?: "global" | "project" | "local";
    readonly cwd?: string;
  }): {
    readonly ok: true;
    readonly removed: boolean;
    readonly content: string;
    readonly source: "local" | "project" | "compat" | "global" | "none";
    readonly filePath: string;
    readonly hasLowerFallback: boolean;
  } {
    const miraHome = this.resolveMiraHomeDir();
    const scope = params.scope ?? (params.cwd ? "local" : "global");
    let targetPath: string;
    if (scope === "global") {
      targetPath = globalTeamProfilePath(miraHome);
    } else {
      if (!params.cwd?.trim()) {
        throw new Error(`Scope "${scope}" requires "cwd"`);
      }
      const resolvedCwd = path.resolve(params.cwd);
      targetPath =
        scope === "project"
          ? projectTeamProfilePath(resolvedCwd)
          : externalProjectTeamProfilePath(resolvedCwd, miraHome);
    }
    let removed = false;
    if (fs.existsSync(targetPath) && fs.statSync(targetPath).isFile()) {
      fs.unlinkSync(targetPath);
      removed = true;
    }
    this.invalidateTeamProfileCache();
    const resolved = this.getTeamProfile(params.cwd);
    return { ok: true, removed, ...resolved };
  }

  /**
   * Builds the team collaboration prompt section injected when team mode is on.
   * Uses `PromptTemplateRegistry` (`team.rules`) + resolved team profile (`local > project > compat > global`).
   */
  buildTeamPromptSection(sessionId: string, cwdOverride?: string): string | undefined {
    const status = this.getStatus(sessionId, cwdOverride);
    if (status.mode !== "on") {
      return [
        "# Subagent Dispatch Rules",
        "- After dispatching subagents via `task`, end your turn immediately—results are delivered automatically via the session inbox and will wake you up.",
        "- Do not call `wait` or poll in a loop from the root session unless you strictly cannot proceed without blocking.",
      ].join("\n");
    }

    const cwd = this.resolveSessionCwd(sessionId, cwdOverride);
    const prompts = this.getPrompts();
    const baseRules = prompts
      ? prompts.show("team.rules", cwd).content
      : [
          "# Team Coordination Rules",
          "- Delegate focused tasks via `task` with clear goals, targets, and acceptance criteria.",
          "- Do not poll running agents; results are delivered automatically to your inbox.",
          "- Use `read agent://<id>` to inspect output and `write agent://<id>` to follow up; `read agent://<id>/assignment` returns an instance's original brief even after it failed.",
          "- Before redispatching to a different role or model, stop the previous instance first.",
        ].join("\n");

    const rigor = this.getRigorStatus({ sessionId, cwd });
    const rigorLevel = rigor.raised ?? rigor.default;
    const sections: string[] = [
      baseRules.trim(),
      `Current team mode: **on** · Rigor: **${rigorLevel}** · Lead guard: **${status.guardEnabled ? "on" : "off"}**`,
    ];

    const profile = this.getTeamProfile(cwd);
    if (profile.content.trim()) {
      sections.push(`## Project Team Profile\n\n${profile.content.trim()}`);
    }

    return sections.join("\n\n");
  }

  private extractBoundSessionIssueSignals(rootSessionId: string): {
    readonly issueNumbers: readonly number[];
    readonly fallbackTitle?: string;
  } {
    const sess = this.getSessions()?.getSession(rootSessionId);
    if (!sess) {
      return { issueNumbers: [] };
    }
    const meta = sess.metadata;
    const nums: number[] = [];
    const pushNum = (val: unknown) => {
      const n = Number(val);
      if (Number.isInteger(n) && n > 0 && !nums.includes(n)) {
        nums.push(n);
      }
    };
    if (meta?.issueNumber !== undefined) {
      pushNum(meta.issueNumber);
    }
    if (Array.isArray(meta?.issueNumbers)) {
      for (const item of meta.issueNumbers) {
        pushNum(item);
      }
    }
    const pushTrailingNumber = (raw: unknown) => {
      if (typeof raw !== "string") return;
      const match = /#(\d+)\s*$/.exec(raw.trim());
      if (match) pushNum(Number(match[1]));
    };
    const metaProvider =
      typeof meta?.issueProviderId === "string" ? meta.issueProviderId : undefined;
    const pushGithubId = (raw: unknown) => {
      if (typeof raw !== "string" || !raw.trim().startsWith("github:")) return;
      pushTrailingNumber(raw);
    };
    const pushGithubKey = (raw: unknown) => {
      if (metaProvider !== undefined && metaProvider !== "github") return;
      pushTrailingNumber(raw);
    };
    pushGithubId(meta?.issueId);
    if (Array.isArray(meta?.issueIds)) {
      for (const item of meta.issueIds) pushGithubId(item);
    }
    pushGithubKey(meta?.issueKey);
    if (Array.isArray(meta?.issueKeys)) {
      for (const item of meta.issueKeys) pushGithubKey(item);
    }
    const rawSources: unknown[] = Array.isArray(meta?.sources)
      ? meta.sources
      : meta?.source
        ? [meta.source]
        : [];
    let sourceTitle: string | undefined;
    for (const src of rawSources) {
      if (!src || typeof src !== "object") continue;
      const rec = src as Record<string, unknown>;
      const isGithubIssueSource =
        rec.kind === "github-issue" ||
        rec.pluginId === "github-issues" ||
        rec.kind === "issue" ||
        rec.pluginId === "issue-board";
      if (!isGithubIssueSource) continue;
      if (rec.number !== undefined) {
        pushNum(rec.number);
      } else {
        for (const rawRef of [
          rec.itemId,
          rec.issueId,
          rec.issueKey,
          rec.issueKeys,
        ]) {
          if (Array.isArray(rawRef)) {
            for (const item of rawRef) pushTrailingNumber(item);
          } else {
            pushTrailingNumber(rawRef);
          }
        }
      }
      if (!sourceTitle && typeof rec.title === "string" && rec.title.trim()) {
        sourceTitle = rec.title.trim();
      }
    }
    if (
      !sourceTitle &&
      typeof meta?.issueTitle === "string" &&
      meta.issueTitle.trim()
    ) {
      sourceTitle = meta.issueTitle.trim();
    }
    const rawSessionTitle = typeof sess.title === "string" ? sess.title.trim() : "";
    const usableSessionTitle =
      rawSessionTitle &&
      rawSessionTitle !== "New Session" &&
      rawSessionTitle !== "新会话"
        ? rawSessionTitle
        : undefined;
    const fallbackTitle = sourceTitle ?? usableSessionTitle;
    return {
      issueNumbers: nums,
      ...(fallbackTitle ? { fallbackTitle } : {}),
    };
  }

  private parseIssueRecordFields(raw: unknown): {
    readonly title?: string;
    readonly body?: string;
    readonly labels: readonly string[];
  } | null {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const rec = raw as Record<string, unknown>;
    const title = typeof rec.title === "string" && rec.title.trim() ? rec.title.trim() : undefined;
    const body = typeof rec.body === "string" && rec.body.trim() ? rec.body : undefined;
    const labels: string[] = [];
    if (Array.isArray(rec.labels)) {
      for (const l of rec.labels) {
        if (typeof l === "string" && l.trim()) {
          labels.push(l.trim());
        } else if (
          l &&
          typeof l === "object" &&
          typeof (l as Record<string, unknown>).name === "string"
        ) {
          const name = String((l as Record<string, unknown>).name).trim();
          if (name) labels.push(name);
        }
      }
    }
    if (title === undefined && body === undefined && labels.length === 0) {
      return null;
    }
    return {
      ...(title !== undefined ? { title } : {}),
      ...(body !== undefined ? { body } : {}),
      labels,
    };
  }

  private computeSyncFallbackSizing(
    sessionId: string,
    cwdOverride?: string,
  ): TeamSizingSuggestion {
    const rootId = this.resolveRootSessionId(sessionId) || sessionId.trim();
    const cwd = this.resolveSessionCwd(rootId || undefined, cwdOverride);
    const bound = rootId
      ? this.extractBoundSessionIssueSignals(rootId)
      : { issueNumbers: [] };
    const primaryIssue = bound.issueNumbers[0];
    const { team } = this.resolveTeamConfig(cwd);
    const boundLabels = rootId ? this.getBoundSessionIssueLabels(rootId) : [];
    const sessionPredicted = rootId ? this.resolveSessionPredictedRigorForSizing(rootId) : undefined;
    return computeTeamSizingSuggestion({
      cwd,
      ...(primaryIssue !== undefined ? { issueNumber: primaryIssue } : {}),
      ...(bound.issueNumbers.length > 0
        ? { issueCount: bound.issueNumbers.length }
        : {}),
      ...(bound.fallbackTitle ? { title: bound.fallbackTitle } : {}),
      ...(boundLabels.length > 0 ? { labels: boundLabels } : {}),
      ...(sessionPredicted ? { predictedRigor: sessionPredicted } : {}),
      ...(team?.rigor ? { rigor: team.rigor } : {}),
      ...(rootId && this.getSessionShape(rootId)
        ? { explicitShape: this.getSessionShape(rootId) }
        : {}),
      isEn: this.isEnglish(),
    });
  }

  private resolveSessionPredictedRigorForSizing(rootId: string): {
    readonly level: TeamRigorLevel;
    readonly reasons: readonly string[];
  } | undefined {
    const prediction = this.rigorPredictionBySession.get(rootId);
    const raised = this.rigorRaisedBySession.get(rootId);
    if (!prediction && !raised) return undefined;
    const level =
      prediction && raised
        ? maxRigorLevel(prediction.level, raised)
        : (raised ?? prediction!.level);
    const reasons = Array.from(
      new Set([
        ...(prediction?.reasons ?? []),
        ...(raised === "strict" &&
        !(prediction?.reasons ?? []).some((r) => r.includes("--rigor"))
          ? ["会话已上调至严格严谨度（strict）"]
          : []),
      ]),
    );
    return { level, reasons };
  }

  async suggestSizing(options: {
    readonly sessionId?: string;
    readonly issue?: number;
    readonly prompt?: string;
    readonly cwd?: string;
    readonly files?: readonly string[];
    readonly predictedRigor?: {
      readonly level: TeamRigorLevel;
      readonly reasons?: readonly string[];
    };
    /** When true, records the opening rigor prediction before computing sizing if none exists yet. */
    readonly persistOpeningPrediction?: boolean;
  }): Promise<TeamSizingSuggestion> {
    const rawSid = options.sessionId?.trim();
    const rootId = rawSid ? this.resolveRootSessionId(rawSid) || rawSid : undefined;
    const cwd = this.resolveSessionCwd(rootId ?? rawSid, options.cwd);
    const bound = rootId
      ? this.extractBoundSessionIssueSignals(rootId)
      : { issueNumbers: [] };

    const explicitIssue =
      typeof options.issue === "number" &&
      Number.isInteger(options.issue) &&
      options.issue > 0
        ? options.issue
        : undefined;
    const issueNumbers =
      explicitIssue !== undefined ? [explicitIssue] : bound.issueNumbers;
    const primaryIssue = issueNumbers[0];

    const collectedTitles: string[] = [];
    const collectedBodies: string[] = [];
    const collectedLabels = new Set<string>(
      rootId ? this.getBoundSessionIssueLabels(rootId) : [],
    );

    if (issueNumbers.length > 0) {
      const showCmd = this.kernel.contributions
        .getAll<CommandDefinition>(COMMAND_CONTRIBUTION_POINT)
        .find((c) => c?.id === "github.show");
      let cachedValues: unknown[] | undefined;
      const loadCachedIssues = async (): Promise<unknown[]> => {
        if (cachedValues !== undefined) return cachedValues;
        cachedValues = [];
        const store = this.getStore();
        if (!store) return cachedValues;
        try {
          const kvPrefix = "plugin:github-issues:issues:";
          if (typeof store.kv.listEntries === "function") {
            const entries = await store.kv.listEntries<unknown>(kvPrefix);
            for (const entry of entries) cachedValues.push(entry.value);
          } else {
            const keys = await store.kv.list(kvPrefix);
            for (const key of keys) {
              cachedValues.push(await store.kv.get<unknown>(key));
            }
          }
        } catch {
          // Best-effort offline cache lookup
        }
        return cachedValues;
      };

      for (const issueNum of issueNumbers.slice(0, 10)) {
        let parsedIssue: ReturnType<TeamModeService["parseIssueRecordFields"]> = null;
        if (showCmd) {
          try {
            const res = await showCmd.handler({ number: issueNum, cwd });
            parsedIssue = this.parseIssueRecordFields(res);
          } catch {
            parsedIssue = null;
          }
        }
        if (!parsedIssue) {
          const values = await loadCachedIssues();
          for (const val of values) {
            const candidates = Array.isArray(val)
              ? val
              : val &&
                  typeof val === "object" &&
                  Array.isArray((val as { issues?: unknown }).issues)
                ? (val as { issues: unknown[] }).issues
                : [val];
            const matched = candidates.find(
              (item) =>
                item &&
                typeof item === "object" &&
                Number((item as Record<string, unknown>).number) === issueNum,
            );
            if (matched) {
              parsedIssue = this.parseIssueRecordFields(matched);
              if (parsedIssue) break;
            }
          }
        }
        if (parsedIssue) {
          if (parsedIssue.title) collectedTitles.push(parsedIssue.title);
          if (parsedIssue.body) collectedBodies.push(parsedIssue.body);
          for (const lbl of parsedIssue.labels) collectedLabels.add(lbl);
        }
      }
    }

    const effectiveTitle =
      collectedTitles.length > 0
        ? collectedTitles.join("\n")
        : explicitIssue === undefined
          ? bound.fallbackTitle
          : undefined;
    const effectiveBody =
      collectedBodies.length > 0 ? collectedBodies.join("\n\n") : undefined;
    const issueLabels = Array.from(collectedLabels);
    const { team } = this.resolveTeamConfig(cwd);

    // Persist opening rigor prediction BEFORE computing sizing so the first
    // sizing suggestion & cached hint immediately reflect the persisted prediction.
    if (
      options.persistOpeningPrediction &&
      rootId &&
      !this.rigorPredictionBySession.has(rootId)
    ) {
      const openingText = [effectiveTitle, effectiveBody, options.prompt]
        .map((s) => s?.trim())
        .filter((s): s is string => Boolean(s))
        .join("\n\n");
      if (openingText || issueLabels.length > 0 || (options.files?.length ?? 0) > 0) {
        this.recordOpeningRigorPrediction(rootId, {
          ...(openingText ? { text: openingText } : {}),
          ...(options.files && options.files.length > 0 ? { files: options.files } : {}),
          ...(issueLabels.length > 0 ? { labels: issueLabels } : {}),
          source: "opening",
          cwd,
        });
      }
    }

    const sessionPredicted = rootId
      ? this.resolveSessionPredictedRigorForSizing(rootId)
      : undefined;
    let mergedPredictedRigor:
      | { readonly level: TeamRigorLevel; readonly reasons: readonly string[] }
      | undefined;
    if (options.predictedRigor && sessionPredicted) {
      mergedPredictedRigor = {
        level: maxRigorLevel(options.predictedRigor.level, sessionPredicted.level),
        reasons: Array.from(
          new Set([
            ...(options.predictedRigor.reasons ?? []),
            ...sessionPredicted.reasons,
          ]),
        ),
      };
    } else if (options.predictedRigor) {
      mergedPredictedRigor = {
        level: options.predictedRigor.level,
        reasons: options.predictedRigor.reasons ?? [],
      };
    } else if (sessionPredicted) {
      mergedPredictedRigor = sessionPredicted;
    }

    const sessionPredictedFiles =
      rootId ? this.rigorPredictionBySession.get(rootId)?.files : undefined;
    const mergedFiles = Array.from(
      new Set([...(options.files ?? []), ...(sessionPredictedFiles ?? [])]),
    );

    return computeTeamSizingSuggestion({
      cwd,
      ...(primaryIssue !== undefined ? { issueNumber: primaryIssue } : {}),
      ...(issueNumbers.length > 0 ? { issueCount: issueNumbers.length } : {}),
      ...(effectiveTitle ? { title: effectiveTitle } : {}),
      ...(effectiveBody ? { body: effectiveBody } : {}),
      ...(options.prompt?.trim() ? { prompt: options.prompt } : {}),
      ...(issueLabels.length > 0 ? { labels: issueLabels } : {}),
      ...(mergedFiles.length > 0 ? { files: mergedFiles } : {}),
      ...(mergedPredictedRigor ? { predictedRigor: mergedPredictedRigor } : {}),
      ...(team?.rigor ? { rigor: team.rigor } : {}),
      ...(rootId && this.getSessionShape(rootId)
        ? { explicitShape: this.getSessionShape(rootId) }
        : {}),
      isEn: this.isEnglish(),
    });
  }

  setSessionShape(sessionId: string, shape: TeamShape): void {
    const rootId = this.resolveRootSessionId(sessionId) || sessionId.trim();
    if (!rootId) return;
    this.explicitShapeBySession.set(rootId, shape);
    this.sizingHints.delete(rootId);
  }

  getSessionShape(sessionId: string): TeamShape | undefined {
    const rootId = this.resolveRootSessionId(sessionId) || sessionId.trim();
    if (!rootId) return undefined;
    const cached = this.explicitShapeBySession.get(rootId);
    if (cached) return cached;
    const sess = this.getSessions()?.getSession(rootId);
    const metaShape = sess?.metadata?.teamShape;
    if (isValidTeamShape(metaShape)) {
      this.explicitShapeBySession.set(rootId, metaShape);
      return metaShape;
    }
    return undefined;
  }

  async appendDispatchBrief(
    sessionId: string,
    entry: {
      readonly agent: string;
      readonly role: string;
      readonly brief: string;
      readonly at?: number;
    },
  ): Promise<void> {
    const rootId = this.resolveRootSessionId(sessionId) || sessionId.trim();
    if (!rootId) return;
    const truncated =
      Buffer.byteLength(entry.brief, "utf8") > 2048
        ? `${entry.brief.slice(0, 1024)}…`
        : entry.brief;
    const item: TeamPlanBriefEntry = {
      agent: entry.agent,
      role: entry.role,
      brief: truncated,
      at: entry.at ?? Date.now(),
    };
    const list = this.briefsBySession.get(rootId) ?? [];
    const nextList = [...list, item].slice(-50);
    this.briefsBySession.set(rootId, nextList);

    const existing = this.plans.get(rootId);
    if (existing) {
      const updated: TeamPlanManifest = { ...existing, briefs: nextList };
      this.plans.set(rootId, updated);
      const store = this.getStore();
      if (store) {
        await store.kv.set(`${TEAM_PLAN_KV_PREFIX}${rootId}`, updated).catch(() => {});
      }
    }
  }

  getSessionDeliveryTarget(sessionId: string): "auto" | "pr" | undefined {
    const rootId = this.resolveRootSessionId(sessionId) || sessionId.trim();
    if (!rootId || rootId === "default") return undefined;
    const raw = this.getSessions()?.getSession(rootId)?.metadata?.deliveryTarget;
    if (typeof raw !== "string") return undefined;
    const norm = raw.trim().toLowerCase();
    return norm === "pr" || norm === "auto" ? norm : undefined;
  }

  getBoundSessionIssueLabels(sessionId: string): readonly string[] {
    const rootId = this.resolveRootSessionId(sessionId) || sessionId.trim();
    if (!rootId || rootId === "default") return [];
    const labels = new Set<string>();
    const meta = this.getSessions()?.getSession(rootId)?.metadata;
    if (Array.isArray(meta?.issueLabels)) {
      for (const item of meta.issueLabels) {
        if (typeof item === "string" && item.trim()) {
          labels.add(item.trim());
        }
      }
    }
    const predLabels = this.rigorPredictionBySession.get(rootId)?.labels;
    if (predLabels) {
      for (const item of predLabels) {
        if (item.trim()) labels.add(item.trim());
      }
    }
    return Array.from(labels);
  }

  getRigorRaised(sessionId: string): TeamRigorLevel | undefined {
    const rootId = this.resolveRootSessionId(sessionId) || sessionId.trim();
    return this.rigorRaisedBySession.get(rootId);
  }

  raiseRigor(sessionId: string, to: TeamRigorLevel = "strict"): TeamRigorLevel {
    const rootId = this.resolveRootSessionId(sessionId) || sessionId.trim();
    const prev = this.rigorRaisedBySession.get(rootId);
    const next = prev ? maxRigorLevel(prev, to) : to;
    this.rigorRaisedBySession.set(rootId, next);
    this.persistRigorRecord(rootId);
    this.invalidateLeadStateCache(rootId);
    this.sizingHints.delete(rootId);
    return next;
  }

  getRigorOverride(sessionId: string): TeamRigorOverride | undefined {
    const rootId = this.resolveRootSessionId(sessionId) || sessionId.trim();
    return this.rigorOverrideBySession.get(rootId);
  }

  setRigorOverride(sessionId: string, override: TeamRigorOverride): void {
    const rootId = this.resolveRootSessionId(sessionId) || sessionId.trim();
    this.rigorOverrideBySession.set(rootId, override);
    this.persistRigorRecord(rootId);
    this.invalidateLeadStateCache(rootId);
  }

  getRigorPrediction(sessionId: string): SessionRigorPrediction | undefined {
    const rootId = this.resolveRootSessionId(sessionId) || sessionId.trim();
    return this.rigorPredictionBySession.get(rootId);
  }

  setRigorPrediction(
    sessionId: string,
    prediction: SessionRigorPrediction,
  ): SessionRigorPrediction {
    const rootId = this.resolveRootSessionId(sessionId) || sessionId.trim();
    this.rigorPredictionBySession.set(rootId, prediction);
    this.persistRigorRecord(rootId);
    this.invalidateLeadStateCache(rootId);
    this.sizingHints.delete(rootId);
    return prediction;
  }

  /**
   * Computes and persists the deterministic opening rigor prediction for a session.
   * Also raises the session rigor floor if any issue/launch label matches configured strict labels.
   */
  recordOpeningRigorPrediction(
    sessionId: string,
    input: {
      readonly text?: string;
      readonly files?: readonly string[];
      readonly labels?: readonly string[];
      readonly raised?: TeamRigorLevel;
      readonly source?: RigorPredictionSource;
      readonly cwd?: string;
    },
  ): SessionRigorPrediction {
    const rootId = this.resolveRootSessionId(sessionId) || sessionId.trim();
    const cwd = this.resolveSessionCwd(rootId || undefined, input.cwd);
    const { team } = this.resolveTeamConfig(cwd);
    const existingRaised = rootId ? this.rigorRaisedBySession.get(rootId) : undefined;
    const effectiveRaised =
      input.raised && existingRaised
        ? maxRigorLevel(existingRaised, input.raised)
        : (input.raised ?? existingRaised);
    const mergedLabels = Array.from(
      new Set([
        ...(rootId ? this.getBoundSessionIssueLabels(rootId) : []),
        ...(input.labels ?? []).map((l) => l.trim()).filter(Boolean),
      ]),
    );

    const strictLabels =
      team?.rigor?.strict?.labels && team.rigor.strict.labels.length > 0
        ? team.rigor.strict.labels
        : DEFAULT_TEAM_RIGOR_STRICT_LABELS;
    const strictLabelSet = new Set(
      strictLabels.map((l) => l.trim().toLowerCase()).filter(Boolean),
    );
    const matchedRiskLabel = mergedLabels.some((l) =>
      strictLabelSet.has(l.trim().toLowerCase()),
    );
    if (rootId && (input.raised === "strict" || matchedRiskLabel)) {
      this.raiseRigor(rootId, "strict");
    }

    const prediction = predictOpeningRigor({
      ...(input.files && input.files.length > 0 ? { files: input.files } : {}),
      ...(input.text ? { text: input.text } : {}),
      ...(mergedLabels.length > 0 ? { labels: mergedLabels } : {}),
      ...(team?.rigor ? { config: team.rigor } : {}),
      ...(effectiveRaised || matchedRiskLabel
        ? { raised: matchedRiskLabel ? "strict" : effectiveRaised }
        : {}),
      ...(input.source ? { source: input.source } : {}),
    });

    if (rootId) {
      this.setRigorPrediction(rootId, prediction);
    }
    return prediction;
  }

  getRigorStatus(options?: { readonly sessionId?: string; readonly cwd?: string }) {
    const rootId = options?.sessionId
      ? this.resolveRootSessionId(options.sessionId) || options.sessionId.trim()
      : undefined;
    const cwd = this.resolveSessionCwd(rootId, options?.cwd);
    const { team } = this.resolveTeamConfig(cwd);
    const config = team?.rigor ?? {
      default: "standard" as const,
      selfPaths: ["**/*.md", "docs/**"],
    };
    const raised = rootId ? this.rigorRaisedBySession.get(rootId) : undefined;
    const override = rootId ? this.rigorOverrideBySession.get(rootId) : undefined;
    const prediction = rootId ? this.rigorPredictionBySession.get(rootId) : undefined;
    const deliveryTarget = rootId ? this.getSessionDeliveryTarget(rootId) : undefined;
    let effectiveLevel: TeamRigorLevel = config.default;
    if (prediction) {
      effectiveLevel = maxRigorLevel(effectiveLevel, prediction.level);
    }
    if (raised) {
      effectiveLevel = maxRigorLevel(effectiveLevel, raised);
    }
    return {
      ...(rootId ? { sessionId: rootId } : {}),
      ...(cwd ? { cwd } : {}),
      default: config.default,
      effectiveLevel,
      selfPaths: config.selfPaths,
      ...(config.strict ? { strict: config.strict } : {}),
      ...(raised ? { raised } : {}),
      ...(override ? { override } : {}),
      ...(prediction
        ? {
            predictedLevel: prediction.level,
            predictedReasons: prediction.reasons,
            prediction,
          }
        : {}),
      ...(deliveryTarget ? { deliveryTarget } : {}),
      teamEnabled: team?.enabled !== false,
    };
  }

  /**
   * Collects every active git workspace target carrying real changes under `rootSessionId`:
   * the lead session's working copy plus any non-read-only, non-reviewer subagent isolated
   * worktrees that still exist on disk and have not been applied or discarded.
   */
  private async collectSessionRigorTargets(
    rootId: string,
    cwdOverride?: string,
  ): Promise<
    readonly {
      readonly label: string;
      readonly cwd: string;
      readonly agentId?: string;
      readonly headSha?: string;
      readonly treeHash?: string;
      readonly baseRef?: string;
      readonly files: readonly string[];
      readonly patch?: string;
    }[]
  > {
    const leadCwd = this.resolveSessionCwd(rootId, cwdOverride);
    const seenCwds = new Set<string>();
    const candidates: Array<{
      readonly label: string;
      readonly cwd: string;
      readonly agentId?: string;
      readonly baseRef?: string;
      readonly baseBranch?: string;
      readonly openingHeadSha?: string;
    }> = [];

    const addCandidate = (
      label: string,
      rawCwd: string,
      meta?: {
        readonly agentId?: string;
        readonly baseRef?: string;
        readonly baseBranch?: string;
        readonly openingHeadSha?: string;
      },
    ) => {
      const trimmed = rawCwd.trim();
      if (!trimmed || !fs.existsSync(trimmed)) return;
      let resolved: string;
      try {
        resolved = fs.realpathSync(trimmed);
      } catch {
        resolved = path.resolve(trimmed);
      }
      if (seenCwds.has(resolved)) return;
      seenCwds.add(resolved);
      candidates.push({
        label,
        cwd: path.resolve(trimmed),
        ...(meta?.agentId ? { agentId: meta.agentId } : {}),
        ...(meta?.baseRef ? { baseRef: meta.baseRef } : {}),
        ...(meta?.baseBranch ? { baseBranch: meta.baseBranch } : {}),
        ...(meta?.openingHeadSha ? { openingHeadSha: meta.openingHeadSha } : {}),
      });
    };

    const sessionsSvc = this.kernel.services.tryGet<SessionService>("sessions");
    const leadSession = rootId ? sessionsSvc?.getSession(rootId) : undefined;
    const baseline = rootId
      ? await sessionsSvc?.getSessionRigorBaseline?.(rootId)
      : undefined;

    const boundWorktreePath = leadSession?.worktree?.path?.trim() || undefined;
    const boundWorktreeExists =
      Boolean(boundWorktreePath) && fs.existsSync(boundWorktreePath!);
    const boundWorktreeMissing = Boolean(boundWorktreePath) && !boundWorktreeExists;

    const resolvePathLoose = (raw: string): string => {
      try {
        return fs.realpathSync(raw);
      } catch {
        return path.resolve(raw);
      }
    };

    const isLeadMainCheckout = (candidatePath: string): boolean => {
      const resolvedCandidate = resolvePathLoose(candidatePath);
      const repoRoot = leadSession?.worktree?.repoRoot?.trim();
      if (repoRoot && resolvePathLoose(repoRoot) === resolvedCandidate) {
        return true;
      }
      if (leadSession?.cwd && resolvePathLoose(leadSession.cwd) === resolvedCandidate) {
        return true;
      }
      return false;
    };

    // Bind rigor checks to the session's dedicated worktree when present; when that worktree
    // has been removed (e.g. after PR merge cleanup), never fall back to inspecting the main
    // checkout HEAD (which may carry unrelated commits merged by others).
    const isFallbackToMainCheckout = boundWorktreeMissing && isLeadMainCheckout(leadCwd);

    if (!isFallbackToMainCheckout) {
      const workspaceCwd =
        boundWorktreeExists && (!cwdOverride?.trim() || isLeadMainCheckout(leadCwd))
          ? boundWorktreePath!
          : leadCwd;
      addCandidate("workspace", workspaceCwd, {
        ...(baseline?.prBaseRef ? { baseRef: baseline.prBaseRef } : {}),
        ...(baseline?.prBaseBranch ? { baseBranch: baseline.prBaseBranch } : {}),
        ...(!baseline?.prBaseRef &&
        !baseline?.prBaseBranch &&
        baseline?.openingGitHeadSha
          ? { openingHeadSha: baseline.openingGitHeadSha }
          : {}),
      });
    }

    const agents = this.getAgents();
    if (agents) {
      const rolesSvc = this.kernel.services.tryGet<{
        discoverRoles: (cwd?: string) => Promise<
          readonly {
            readonly name: string;
            readonly reviewsPeers?: boolean;
            readonly readOnly?: boolean;
          }[]
        >;
      }>("roles");
      const discovered = rolesSvc ? await rolesSvc.discoverRoles(leadCwd).catch(() => []) : [];
      const roleMeta = new Map(discovered.map((r) => [r.name.trim().toLowerCase(), r] as const));
      const nonCodingRoles = new Set([
        "qa",
        "reviewer",
        "security-reviewer",
        "scout",
        "explore",
        "research",
        "plan",
        "ops",
        "chore",
        "browser",
      ]);

      const sessionAgents = agents.listAgents({ sessionId: rootId });
      for (const agent of sessionAgents) {
        const lowerRole = agent.role.trim().toLowerCase();
        const meta = roleMeta.get(lowerRole);
        if (meta?.readOnly || meta?.reviewsPeers || nonCodingRoles.has(lowerRole)) {
          continue;
        }
        if (isAgentIsolationInfo(agent.isolation)) {
          const st = agent.isolation.status;
          if (st === "discarded" || st === "applied" || st === "no_changes") {
            continue;
          }
          if (agent.isolation.worktreePath) {
            const isoBaseRef =
              agent.isolation.diffBaseCommit?.trim() ||
              agent.isolation.baseCommit?.trim() ||
              undefined;
            const isoBaseBranch =
              typeof (agent.isolation as { baseBranch?: unknown }).baseBranch === "string"
                ? (agent.isolation as { baseBranch?: string }).baseBranch?.trim() || undefined
                : undefined;
            addCandidate(agent.name || agent.id, agent.isolation.worktreePath, {
              agentId: agent.id,
              ...(isoBaseRef ? { baseRef: isoBaseRef } : {}),
              ...(isoBaseBranch ? { baseBranch: isoBaseBranch } : {}),
            });
          }
        }
      }
    }

    const targets: Array<{
      readonly label: string;
      readonly cwd: string;
      readonly agentId?: string;
      readonly headSha?: string;
      readonly treeHash?: string;
      readonly baseRef?: string;
      readonly files: readonly string[];
      readonly patch?: string;
    }> = [];

    for (const cand of candidates) {
      const [snapshot, changes] = await Promise.all([
        captureGitTargetSnapshot(cand.cwd),
        collectWorkspaceChanges(cand.cwd, {
          ...(cand.baseRef ? { baseRef: cand.baseRef } : {}),
          ...(cand.baseBranch ? { baseBranch: cand.baseBranch } : {}),
          ...(cand.openingHeadSha ? { openingHeadSha: cand.openingHeadSha } : {}),
        }),
      ]);
      if (!snapshot.isGitRepo) continue;
      targets.push({
        label: cand.label,
        cwd: cand.cwd,
        ...(cand.agentId ? { agentId: cand.agentId } : {}),
        ...(snapshot.headCommit ? { headSha: snapshot.headCommit } : {}),
        ...(snapshot.treeHash ? { treeHash: snapshot.treeHash } : {}),
        ...(changes.baseRef ? { baseRef: changes.baseRef } : {}),
        files: changes.files,
        ...(changes.patch ? { patch: changes.patch } : {}),
      });
    }

    return targets;
  }

  /**
   * Evaluates rigor readiness across the lead workspace and any unmerged coding subagent
   * worktrees under `sessionId`. Used by `team://rigor`, `team.rigor.check`,
   * silence watch, and the `delivery=pr` outcome readiness gate.
   */
  async checkSessionRigorReadiness(
    sessionId: string,
    options?: {
      readonly cwd?: string;
      readonly labels?: readonly string[];
    },
  ): Promise<SessionRigorReadinessResult> {
    const rootId = this.resolveRootSessionId(sessionId) || sessionId.trim();
    const cwd = this.resolveSessionCwd(rootId, options?.cwd);
    const status = this.getRigorStatus({ sessionId: rootId, cwd });
    const mergedLabels = Array.from(
      new Set([
        ...this.getBoundSessionIssueLabels(rootId),
        ...(options?.labels ?? []).map((l) => l.trim()).filter(Boolean),
      ]),
    );

    const allTargets = await this.collectSessionRigorTargets(rootId, options?.cwd);
    const changedTargets = allTargets.filter((t) => t.files.length > 0);

    if (changedTargets.length === 0) {
      const primary = allTargets[0];
      const readiness = await this.checkMergeReadiness({
        sessionId: rootId,
        cwd: primary?.cwd ?? cwd,
        ...(primary?.headSha ? { headSha: primary.headSha } : {}),
        files: [],
        ...(mergedLabels.length > 0 ? { labels: mergedLabels } : {}),
      });
      return {
        sessionId: rootId,
        cwd: primary?.cwd ?? cwd,
        ...(primary?.headSha ? { headSha: primary.headSha } : {}),
        ...(primary?.treeHash ? { treeHash: primary.treeHash } : {}),
        ...(primary?.baseRef ? { baseRef: primary.baseRef } : {}),
        files: [],
        hasChanges: false,
        ...(status.deliveryTarget ? { deliveryTarget: status.deliveryTarget } : {}),
        ...(status.predictedLevel ? { predictedLevel: status.predictedLevel } : {}),
        ...(status.predictedReasons ? { predictedReasons: status.predictedReasons } : {}),
        ...(status.prediction ? { prediction: status.prediction } : {}),
        ...readiness,
        targets: primary
          ? [
              {
                label: primary.label,
                cwd: primary.cwd,
                ...(primary.agentId ? { agentId: primary.agentId } : {}),
                ...(primary.headSha ? { headSha: primary.headSha } : {}),
                ...(primary.treeHash ? { treeHash: primary.treeHash } : {}),
                ...(primary.baseRef ? { baseRef: primary.baseRef } : {}),
                files: [],
                readiness,
              },
            ]
          : [],
      };
    }

    const evaluatedTargets: SessionRigorTargetReadiness[] = [];
    for (const target of changedTargets) {
      const readiness = await this.checkMergeReadiness({
        sessionId: rootId,
        cwd: target.cwd,
        configCwd: cwd,
        ...(target.headSha ? { headSha: target.headSha } : {}),
        files: target.files,
        ...(target.patch ? { patch: target.patch } : {}),
        ...(mergedLabels.length > 0 ? { labels: mergedLabels } : {}),
        ...(target.agentId ? { targetAgentId: target.agentId } : {}),
      });
      evaluatedTargets.push({
        label: target.label,
        cwd: target.cwd,
        ...(target.agentId ? { agentId: target.agentId } : {}),
        ...(target.headSha ? { headSha: target.headSha } : {}),
        ...(target.treeHash ? { treeHash: target.treeHash } : {}),
        ...(target.baseRef ? { baseRef: target.baseRef } : {}),
        files: target.files,
        readiness,
      });
    }

    if (evaluatedTargets.length === 1) {
      const only = evaluatedTargets[0]!;
      return {
        sessionId: rootId,
        cwd: only.cwd,
        ...(only.headSha ? { headSha: only.headSha } : {}),
        ...(only.treeHash ? { treeHash: only.treeHash } : {}),
        ...(only.baseRef ? { baseRef: only.baseRef } : {}),
        files: only.files,
        hasChanges: true,
        ...(status.deliveryTarget ? { deliveryTarget: status.deliveryTarget } : {}),
        ...(status.predictedLevel ? { predictedLevel: status.predictedLevel } : {}),
        ...(status.predictedReasons ? { predictedReasons: status.predictedReasons } : {}),
        ...(status.prediction ? { prediction: status.prediction } : {}),
        ...only.readiness,
        targets: evaluatedTargets,
      };
    }

    let aggLevel: TeamRigorLevel = "self";
    let aggBaseLevel: TeamRigorLevel = "self";
    const aggFiles = new Set<string>();
    const aggTriggers = new Set<string>();
    const aggRequired = new Set<MergeReadinessResult["required"][number]>();
    const aggPresent: Array<MergeReadinessResult["present"][number]> = [];
    const aggMissing: MissingVerdictRequirement[] = [];
    const blockedSections: string[] = [];
    let anyOverrideApplied = false;
    let firstVendorNote: string | undefined;

    for (const target of evaluatedTargets) {
      aggLevel = maxRigorLevel(aggLevel, target.readiness.level);
      aggBaseLevel = maxRigorLevel(aggBaseLevel, target.readiness.baseLevel);
      if (target.readiness.overrideApplied) anyOverrideApplied = true;
      if (!firstVendorNote && target.readiness.vendorCheckNote) {
        firstVendorNote = target.readiness.vendorCheckNote;
      }
      for (const f of target.files) aggFiles.add(f);
      for (const tr of target.readiness.triggers) aggTriggers.add(tr);
      for (const req of target.readiness.required) aggRequired.add(req);
      aggPresent.push(...target.readiness.present);
      if (!target.readiness.ok) {
        const shortSha = target.headSha ? target.headSha.slice(0, 8) : "HEAD";
        for (const m of target.readiness.missing) {
          aggMissing.push({
            ...m,
            reason: `[${target.label} @${shortSha}] ${m.reason}`,
          });
        }
        if (target.readiness.blockedReason) {
          blockedSections.push(`[${target.label} @${shortSha}]\n${target.readiness.blockedReason}`);
        }
      }
    }

    const ok = evaluatedTargets.every((t) => t.readiness.ok);
    const primary = evaluatedTargets[0]!;
    return {
      sessionId: rootId,
      cwd,
      ...(primary.headSha ? { headSha: primary.headSha } : {}),
      ...(primary.treeHash ? { treeHash: primary.treeHash } : {}),
      ...(primary.baseRef ? { baseRef: primary.baseRef } : {}),
      files: Array.from(aggFiles),
      hasChanges: true,
      ...(status.deliveryTarget ? { deliveryTarget: status.deliveryTarget } : {}),
      ...(status.predictedLevel ? { predictedLevel: status.predictedLevel } : {}),
      ...(status.predictedReasons ? { predictedReasons: status.predictedReasons } : {}),
      ...(status.prediction ? { prediction: status.prediction } : {}),
      ok,
      level: aggLevel,
      baseLevel: aggBaseLevel,
      triggers: Array.from(aggTriggers),
      overrideApplied: anyOverrideApplied,
      required: Array.from(aggRequired),
      present: aggPresent,
      missing: aggMissing,
      ...(blockedSections.length > 0 ? { blockedReason: blockedSections.join("\n\n") } : {}),
      ...(firstVendorNote ? { vendorCheckNote: firstVendorNote } : {}),
      targets: evaluatedTargets,
    };
  }

  /**
   * Agent-native rigor view behind `team://rigor`. Resolves
   * the caller's root session and its workspace (including unmerged coding subagent worktrees),
   * measures actual diffs, and returns readiness plus persisted opening prediction & deliveryTarget.
   */
  async readSessionRigor(sessionId: string, cwdOverride?: string) {
    const rootId = this.resolveRootSessionId(sessionId) || sessionId.trim();
    const cwd = this.resolveSessionCwd(rootId, cwdOverride);
    const [readiness, status, conflictingAuthors] = await Promise.all([
      this.checkSessionRigorReadiness(rootId, { cwd }),
      Promise.resolve(this.getRigorStatus({ sessionId: rootId, cwd })),
      this.resolveSessionAuthorAttributions(rootId, { cwd }).catch(() => []),
    ]);
    return {
      ...readiness,
      default: status.default,
      effectiveLevel: status.effectiveLevel,
      ...(status.raised ? { raised: status.raised } : {}),
      ...(status.override ? { override: status.override } : {}),
      ...(conflictingAuthors.length > 0 ? { conflictingAuthors } : {}),
      missing: readiness.missing.map((m) => ({
        ...m,
        hint:
          m.roles.length === 0
            ? "No eligible role is dispatchable; ask the user (user-only) to re-enable one, or request a lower level with `team_mode` action `lower_rigor`."
            : m.kind === "review"
              ? `Spawn a ${m.roles[0]} teammate on a model from a different vendor than the author and have it yield a pass verdict for this HEAD.`
              : `Spawn a ${m.roles[0]} teammate to verify this HEAD and yield a pass verdict.`,
      })),
    };
  }

  /**
   * Shared by `team.rigor.lower.request` and `team_mode lower_rigor`: emits a user-only approval
   * card pinned to the current HEAD and records the override only when the user approves.
   */
  async requestRigorLower(input: {
    readonly sessionId: string;
    readonly to: "self" | "standard";
    readonly reason: string;
    readonly headSha?: string;
    readonly cwd?: string;
    /**
     * When `false` (CLI / RPC default), emits the user-only approval card and returns immediately
     * with `status: "pending_approval"` while applying the override asynchronously upon approval.
     * When `true` (default, used by `team_mode lower_rigor`), awaits the user's decision.
     */
    readonly wait?: boolean;
  }): Promise<
    | {
        readonly ok: false;
        readonly approved: false;
        readonly sessionId: string;
        readonly headSha: string;
        readonly message: string;
      }
    | {
        readonly ok: true;
        readonly approved: false;
        readonly pending: true;
        readonly status: "pending_approval";
        readonly sessionId: string;
        readonly headSha: string;
        readonly to: "self" | "standard";
        readonly reason: string;
        readonly message: string;
      }
    | {
        readonly ok: true;
        readonly approved: true;
        readonly sessionId: string;
        readonly override: TeamRigorOverride;
        readonly conflictingAuthors?: readonly CommitAuthorAttribution[];
      }
  > {
    const sessions = this.getSessions();
    const sid = input.sessionId;
    if (!sessions || !sessions.getSession(sid)) {
      throw new AppError("SESSION_NOT_FOUND", -32004, `Session "${sid}" not found`, {
        sessionId: sid,
      });
    }
    const cwd = this.resolveSessionCwd(sid, input.cwd);
    const headSha = input.headSha ?? (await captureGitTargetSnapshot(cwd)).headCommit;
    if (!headSha) {
      throw new AppError(
        "GIT_NOT_REPO",
        -32004,
        "Unable to determine HEAD commit SHA; pass --head <sha> or run in a git repository.",
        { sessionId: sid, cwd },
      );
    }
    const { to, reason } = input;
    const rootId = this.resolveRootSessionId(sid) || sid;
    const authorAttributions = await this.resolveSessionAuthorAttributions(rootId, {
      cwd,
      headSha,
    });
    const conflictSummary =
      authorAttributions.length > 0 ? formatConflictingAuthors(authorAttributions) : "";
    const decisionPromise = sessions.requestInteractiveApproval(sid, {
      action: `下调严谨度至 ${to}`,
      detail: {
        kind: "rigor-lower",
        userOnly: true,
        sessionId: sid,
        to,
        headSha,
        reason,
        ...(authorAttributions.length > 0
          ? { conflictingAuthors: authorAttributions }
          : {}),
        summary: `请求将当前提交 ${headSha.slice(0, 8)} 的严谨度下调为「${to}」，理由：${reason}${conflictSummary ? `；涉及提交与作者模型：${conflictSummary}` : ""}（提交变更后自动失效）。`,
      },
    });
    if (input.wait === false) {
      void decisionPromise
        .then((decision) => {
          if (decision.kind !== "deny") {
            this.setRigorOverride(sid, {
              to,
              headSha,
              reason,
              approvedAt: Date.now(),
            });
          }
        })
        .catch(() => {});
      return {
        ok: true,
        approved: false,
        pending: true,
        status: "pending_approval",
        sessionId: sid,
        headSha,
        to,
        reason,
        message: `已发起严谨度下调审批卡片（${headSha.slice(0, 8)} → ${to}），等待用户在会话中批准。`,
      };
    }
    const decision = await decisionPromise;
    if (decision.kind === "deny") {
      return {
        ok: false,
        approved: false,
        sessionId: sid,
        headSha,
        message: "用户未批准下调严谨度。",
      };
    }
    const override: TeamRigorOverride = {
      to,
      headSha,
      reason,
      approvedAt: Date.now(),
    };
    this.setRigorOverride(sid, override);
    return {
      ok: true,
      approved: true,
      sessionId: sid,
      override,
      ...(authorAttributions.length > 0
        ? { conflictingAuthors: authorAttributions }
        : {}),
    };
  }

  async checkMergeReadiness(input: {
    readonly cwd?: string;
    /** Optional workspace directory for resolving team.rigor / role policies (defaults to cwd). */
    readonly configCwd?: string;
    readonly headSha?: string;
    readonly files: readonly string[];
    readonly patch?: string;
    readonly labels?: readonly string[];
    readonly sessionId?: string;
    readonly authorVendor?: string;
    /** Optional coding agent ID when checking an isolated subagent worktree. */
    readonly targetAgentId?: string;
  }): Promise<MergeReadinessResult> {
    const rootId = input.sessionId
      ? this.resolveRootSessionId(input.sessionId) || input.sessionId.trim()
      : undefined;
    const cwd = this.resolveSessionCwd(rootId, input.cwd);
    const policyCwd = input.configCwd?.trim()
      ? path.resolve(input.configCwd.trim())
      : cwd;
    const { team } = this.resolveTeamConfig(policyCwd);
    const headTreeHash =
      cwd && input.headSha ? await resolveCommitTreeHash(cwd, input.headSha) : undefined;
    const agents = this.kernel.services.tryGet<AgentService>("agents");
    const verdicts = agents?.listVerdicts
      ? agents.listVerdicts({
          ...(rootId ? { sessionId: rootId } : {}),
          ...(cwd ? { cwd } : {}),
          ...(rootId && input.headSha
            ? {
                includeCrossSessionCommit: {
                  headSha: input.headSha,
                  ...(headTreeHash ? { headTreeHash } : {}),
                },
              }
            : {}),
        })
      : [];

    const rolesSvc = this.kernel.services.tryGet<{
      discoverRoles: (cwd?: string) => Promise<
        readonly {
          readonly name: string;
          readonly reviewsPeers?: boolean;
          readonly readOnly?: boolean;
        }[]
      >;
    }>("roles");
    const discovered = rolesSvc ? await rolesSvc.discoverRoles(policyCwd).catch(() => []) : [];
    const roleMetaByName = new Map(
      discovered.map((r) => [r.name.toLowerCase(), r] as const),
    );
    const forbid = team?.guard.enabled !== false ? (team?.guard.forbidRoles ?? []) : [];
    const allow = team?.flow.allow ?? [];
    const isAllowed = (name: string): boolean => {
      const lower = name.toLowerCase();
      if (forbid.some((f) => {
        const fl = f.trim().toLowerCase();
        return fl === lower || lower.startsWith(`${fl}-`);
      })) {
        return false;
      }
      if (allow.length > 0) {
        return allow.some((a) => a.trim().toLowerCase() === lower);
      }
      return true;
    };
    const peerReviewRoles = discovered.length > 0
      ? discovered.filter((r) => r.reviewsPeers === true && isAllowed(r.name)).map((r) => r.name)
      : ["qa", "reviewer", "security-reviewer"].filter(isAllowed);
    const availableGateRoles = peerReviewRoles.filter((r) => r.toLowerCase() === "qa");
    const availableReviewRoles = peerReviewRoles.filter((r) => r.toLowerCase() !== "qa");

    // Verdicts recorded by other hosts count the same
    // for readiness; they carry no Mira session, so author attribution below uses local ones.
    const sharedVerdicts =
      cwd && input.headSha ? await fetchSharedVerdicts(cwd, [input.headSha, headTreeHash]) : [];
    const raised = rootId ? this.rigorRaisedBySession.get(rootId) : undefined;
    const override = rootId ? this.rigorOverrideBySession.get(rootId) : undefined;

    // Resolve all commit/change authors
    // (including cross-session commits when verdicts on the same commit are reused)
    // so cross-vendor merge-readiness checks cover every actual author vendor.
    const authorVendors = new Set<string>();
    let authorAttributions: CommitAuthorAttribution[] = [];
    if (input.authorVendor?.trim()) {
      authorVendors.add(input.authorVendor.trim().toLowerCase());
    } else if (rootId) {
      const otherVerdictRootIds = new Set<string>();
      for (const v of verdicts) {
        const vRoot = this.resolveRootSessionId(v.parentSessionId) || v.parentSessionId.trim();
        if (!vRoot || vRoot === rootId) continue;
        if (input.headSha && !verdictMatchesCommit(v.verdict, input.headSha, headTreeHash)) {
          continue;
        }
        otherVerdictRootIds.add(vRoot);
      }
      const crossCommitAuthors =
        input.headSha && agents?.getAuthoredCommitsForCommit
          ? agents.getAuthoredCommitsForCommit(input.headSha, cwd)
          : [];

      const collectReviewTargetsForRoot = (targetRoot: string, includeTargetAgent: boolean): string[] => {
        const targets: string[] = [];
        if (includeTargetAgent && input.targetAgentId) {
          targets.push(input.targetAgentId);
        }
        if (agents) {
          const rootAgents = agents.listAgents({ sessionId: targetRoot });
          for (const v of verdicts) {
            if (v.verdict.kind !== "review" || v.verdict.outcome !== "pass") continue;
            if (input.headSha && !verdictMatchesCommit(v.verdict, input.headSha, headTreeHash)) {
              continue;
            }
            const reviewerRec = rootAgents.find((a) => a.id === v.agentId);
            for (const targetRef of reviewerRec?.reviews ?? []) {
              targets.push(targetRef);
            }
          }
        }
        return targets;
      };

      let includeLeadFallbackForCurrentRoot = true;
      if (
        input.headSha &&
        (otherVerdictRootIds.size > 0 || crossCommitAuthors.length > 0)
      ) {
        const sessionsSvc = this.kernel.services.tryGet<SessionService>("sessions");
        const baseline = await sessionsSvc?.getSessionRigorBaseline?.(rootId);
        const sameAsOpeningHead =
          Boolean(baseline?.openingGitHeadSha) &&
          baseline!.openingGitHeadSha!.trim().toLowerCase() ===
            input.headSha.trim().toLowerCase();
        if (sameAsOpeningHead) {
          const ownCommits =
            agents?.getAuthoredCommits?.(rootId, {
              ...(cwd ? { cwd } : {}),
              headSha: input.headSha,
            }) ?? [];
          const ownAgents = agents?.listAgents({ sessionId: rootId }) ?? [];
          const hasOwnCodingAgent = ownAgents.some((a) => {
            const meta = roleMetaByName.get(a.role.trim().toLowerCase());
            return !meta?.readOnly && !meta?.reviewsPeers;
          });
          if (ownCommits.length === 0 && !hasOwnCodingAgent) {
            includeLeadFallbackForCurrentRoot = false;
          }
        }
      }

      const mergedAttrs: CommitAuthorAttribution[] = [];
      const seenAttrKeys = new Set<string>();
      const pushAttrs = (items: readonly CommitAuthorAttribution[]) => {
        for (const item of items) {
          const key = `${item.actor}|${item.role ?? ""}|${item.vendor ?? ""}|${item.servedModel ?? ""}|${item.commit ?? ""}`;
          if (seenAttrKeys.has(key)) continue;
          seenAttrKeys.add(key);
          mergedAttrs.push(item);
        }
      };

      pushAttrs(
        await this.resolveSessionAuthorAttributions(rootId, {
          cwd,
          headSha: input.headSha,
          reviewTargets: collectReviewTargetsForRoot(rootId, true),
          roleMetaByName,
          includeLeadFallback: includeLeadFallbackForCurrentRoot,
        }),
      );
      for (const priorRootId of otherVerdictRootIds) {
        pushAttrs(
          await this.resolveSessionAuthorAttributions(priorRootId, {
            cwd,
            headSha: input.headSha,
            reviewTargets: collectReviewTargetsForRoot(priorRootId, false),
            roleMetaByName,
            includeLeadFallback: true,
          }),
        );
      }
      pushAttrs(crossCommitAuthors);

      authorAttributions = mergedAttrs;
      for (const attr of authorAttributions) {
        const v = attr.vendor ?? vendorOf(attr.resolvedModel ?? attr.servedModel);
        if (v) authorVendors.add(v);
      }
    }

    const mergedLabels = Array.from(
      new Set([
        ...(rootId ? this.getBoundSessionIssueLabels(rootId) : []),
        ...(input.labels ?? []).map((l) => l.trim()).filter(Boolean),
      ]),
    );
    const authorVendorList = Array.from(authorVendors);
    return evaluateMergeReadiness({
      ...(input.headSha ? { headSha: input.headSha } : {}),
      ...(headTreeHash ? { headTreeHash } : {}),
      files: input.files,
      ...(input.patch ? { patch: input.patch } : {}),
      ...(mergedLabels.length > 0 ? { labels: mergedLabels } : {}),
      ...(team?.rigor ? { config: team.rigor } : {}),
      teamEnabled: team?.enabled !== false,
      verdicts: [...verdicts, ...sharedVerdicts],
      availableReviewRoles,
      availableGateRoles,
      ...(authorVendorList.length > 0 ? { authorVendors: authorVendorList } : {}),
      ...(authorAttributions.length > 0 ? { authorAttributions } : {}),
      ...(raised ? { raised } : {}),
      ...(override ? { override } : {}),
    });
  }

  private async resolveSessionAuthorAttributions(
    rootId: string,
    options?: {
      readonly cwd?: string;
      readonly headSha?: string;
      readonly reviewTargets?: readonly string[];
      readonly roleMetaByName?: ReadonlyMap<
        string,
        { readonly readOnly?: boolean; readonly reviewsPeers?: boolean }
      >;
      readonly includeLeadFallback?: boolean;
    },
  ): Promise<CommitAuthorAttribution[]> {
    if (!rootId) return [];
    const agents = this.kernel.services.tryGet<{
      listAgents: (q: { readonly sessionId: string }) => readonly AgentRecord[];
      getAuthoredCommits?: (
        sessionId: string,
        opts?: { readonly cwd?: string; readonly headSha?: string },
      ) => readonly CommitAuthorAttribution[];
    }>("agents");
    const sessionAgents = agents?.listAgents({ sessionId: rootId }) ?? [];
    const authoredCommits =
      agents?.getAuthoredCommits?.(rootId, {
        ...(options?.cwd ? { cwd: options.cwd } : {}),
        ...(options?.headSha ? { headSha: options.headSha } : {}),
      }) ?? [];

    let roleMetaByName = options?.roleMetaByName;
    if (!roleMetaByName) {
      const rolesSvc = this.kernel.services.tryGet<{
        discoverRoles: (cwd?: string) => Promise<
          readonly {
            readonly name: string;
            readonly reviewsPeers?: boolean;
            readonly readOnly?: boolean;
          }[]
        >;
      }>("roles");
      const discovered = rolesSvc
        ? await rolesSvc.discoverRoles(options?.cwd).catch(() => [])
        : [];
      const map = new Map<
        string,
        { readonly readOnly?: boolean; readonly reviewsPeers?: boolean }
      >();
      for (const r of discovered) {
        map.set(r.name.trim().toLowerCase(), {
          readOnly: r.readOnly === true,
          reviewsPeers: r.reviewsPeers === true,
        });
      }
      roleMetaByName = map;
    }

    const sessions = this.kernel.services.tryGet<{
      getSession: (id: string) =>
        | {
            readonly servedModel?: string | { readonly id: string };
            readonly model?: { readonly provider: string; readonly id: string };
          }
        | undefined;
    }>("sessions");
    const sess = sessions?.getSession(rootId);
    const rawServed = sess?.servedModel;
    const rawServedStr = typeof rawServed === "string" ? rawServed : rawServed?.id;
    const leadModel =
      rawServedStr?.trim() ||
      (sess?.model ? `${sess.model.provider}/${sess.model.id}` : undefined);

    const raw = collectSessionAuthorAttributions({
      authoredCommits,
      sessionAgents,
      reviewTargets: options?.reviewTargets,
      targetCwd: options?.cwd,
      getRoleMeta: (r) => roleMetaByName?.get(r),
      ...(options?.includeLeadFallback === false ? {} : { leadModel }),
    });

    const modelSvc = this.kernel.services.tryGet<{
      resolveModelTarget?: (ref: {
        readonly provider?: string;
        readonly id: string;
      }) => Promise<string | undefined>;
    }>("models");
    if (!modelSvc?.resolveModelTarget) return raw;

    const out: CommitAuthorAttribution[] = [];
    for (const attr of raw) {
      if (!attr.vendor && attr.servedModel) {
        const ref = parseModelStringToRef(attr.servedModel);
        if (ref) {
          const resolvedModel = await modelSvc.resolveModelTarget(ref).catch(() => undefined);
          const vendor = vendorOf(resolvedModel ?? attr.servedModel);
          out.push({
            ...attr,
            ...(resolvedModel ? { resolvedModel } : {}),
            ...(vendor ? { vendor } : {}),
          });
          continue;
        }
      }
      out.push(attr);
    }
    return out;
  }

  getSessionSizingHint(sessionId: string): TeamSizingSuggestion | undefined {
    const rootId = this.resolveRootSessionId(sessionId) || sessionId.trim();
    if (!rootId) return undefined;
    return this.sizingHints.get(rootId);
  }

  async ensureSessionSizingHint(
    sessionId: string,
    options?: {
      readonly prompt?: string;
      readonly cwd?: string;
      readonly issue?: number;
    },
  ): Promise<TeamSizingSuggestion> {
    const rootId = this.resolveRootSessionId(sessionId) || sessionId.trim();
    if (rootId) {
      const cached = this.sizingHints.get(rootId);
      const hasPrompt = typeof options?.prompt === "string" && options.prompt.trim().length > 0;
      if (cached && (!this.syncFallbackHintIds.has(rootId) || !hasPrompt)) {
        return cached;
      }
    }
    this.syncFallbackHintIds.delete(rootId);
    const suggestion = await this.suggestSizing({
      ...(rootId ? { sessionId: rootId } : {}),
      ...(options?.cwd ? { cwd: options.cwd } : {}),
      ...(options?.prompt ? { prompt: options.prompt } : {}),
      ...(options?.issue !== undefined ? { issue: options.issue } : {}),
      persistOpeningPrediction: true,
    });
    if (rootId) {
      this.sizingHints.set(rootId, suggestion);
    }
    return suggestion;
  }

  private toRoleSummaryItem(role: RoleDescriptor): TeamRoleSummaryItem {
    const resolvedModelRef =
      role.resolvedModelRef ??
      (role.resolvedModel
        ? role.resolvedModel.provider
          ? `${role.resolvedModel.provider}/${role.resolvedModel.id}`
          : role.resolvedModel.id
        : null);
    return {
      name: role.name,
      label: role.label,
      description: role.description,
      source: role.source,
      modelSpec: role.modelSpec ?? null,
      resolvedModel: role.resolvedModel ?? null,
      resolvedModelRef,
      resolvedModelLabel: role.resolvedModelLabel ?? null,
      thinkingLevel: role.thinkingLevel ?? null,
      readOnly: role.readOnly,
      blocking: role.blocking,
      reviewsPeers: role.reviewsPeers === true,
      disabled: role.disabled,
      forbiddenByGuard: role.forbiddenByGuard === true,
      spawns: role.spawns ?? null,
    };
  }

  async getRolesView(
    sessionId: string,
    options?: { readonly cwd?: string; readonly name?: string },
  ): Promise<TeamRolesListView | TeamRoleDetailView | null> {
    const rawSid = sessionId.trim();
    const rootId = rawSid ? this.resolveRootSessionId(rawSid) || rawSid : "default";
    const cwd = this.resolveSessionCwd(
      rootId !== "default" ? rootId : undefined,
      options?.cwd,
    );
    const rolesSvc = this.kernel.services.tryGet<RoleRegistry>("roles");
    const requestedName = options?.name?.trim();
    if (requestedName) {
      const found = rolesSvc ? await rolesSvc.getRole(requestedName, cwd) : null;
      if (!found) return null;
      const resolvedModelRef =
        found.resolvedModelRef ??
        (found.resolvedModel
          ? found.resolvedModel.provider
            ? `${found.resolvedModel.provider}/${found.resolvedModel.id}`
            : found.resolvedModel.id
          : null);
      return {
        kind: "detail",
        sessionId: rootId,
        cwd,
        role: {
          name: found.name,
          label: found.label,
          description: found.description,
          source: found.source,
          filePath: found.filePath ?? null,
          modelSpec: found.modelSpec ?? null,
          resolvedModel: found.resolvedModel ?? null,
          resolvedModelRef,
          resolvedModelLabel: found.resolvedModelLabel ?? null,
          thinkingLevel: found.thinkingLevel ?? null,
          readOnly: found.readOnly,
          blocking: found.blocking,
          askUser: found.askUser === true,
          reviewsPeers: found.reviewsPeers === true,
          disabled: found.disabled,
          forbiddenByGuard: found.forbiddenByGuard === true,
          spawns: found.spawns ?? null,
          tools: found.tools ?? null,
          autoloadSkills: found.autoloadSkills ?? [],
          guardrails: found.guardrails ?? null,
          warnings: found.warnings ?? [],
          body: found.body,
        },
      };
    }

    const discovered = rolesSvc ? await rolesSvc.discoverRoles(cwd) : [];
    const isEn = this.isEnglish();
    return {
      kind: "list",
      sessionId: rootId,
      cwd,
      total: discovered.length,
      roles: discovered.map((r) => this.toRoleSummaryItem(r)),
      detailHint: isEn
        ? 'Read "team://roles/<name>" for full prompt body, tools, and guardrail details.'
        : '如需查看某个角色的完整提示词正文、工具与护栏详情，请调用 read("team://roles/<角色名>")。',
    };
  }

  private resolveSyncChangeGateSummary(cwd: string): TeamDeliveryPolicySummary["changeGate"] {
    try {
      const snap = this.getLayeredConfig()?.getSnapshot(cwd);
      const cg = snap?.config.changeGate;
      if (cg) {
        return {
          blockedPaths: cg.blockedPaths,
          sqlScan: cg.sqlScan,
          blockedLabels: cg.blockedLabels,
        };
      }
    } catch {
      // Fall back to schema defaults
    }
    return {
      blockedPaths: [...DEFAULT_CHANGE_GATE_BLOCKED_PATHS],
      sqlScan: true,
      blockedLabels: [...DEFAULT_CHANGE_GATE_BLOCKED_LABELS],
    };
  }

  private async resolveDeliveryPolicySummary(
    cwd: string,
    sessionId?: string,
  ): Promise<TeamDeliveryPolicySummary> {
    const changeGate = this.resolveSyncChangeGateSummary(cwd);
    let repo: string | null = null;
    let deliveryTarget: string | null = sessionId
      ? (this.getSessionDeliveryTarget(sessionId) ?? null)
      : null;
    let claimMode: string | null = null;
    let requireClaimBeforeWork: boolean | null = null;

    const policyCmd = this.kernel.contributions
      .getAll<CommandDefinition>(COMMAND_CONTRIBUTION_POINT)
      .find((c) => c?.id === "github.policy.get");
    if (policyCmd) {
      try {
        const res = await policyCmd.handler({ cwd });
        if (res && typeof res === "object" && !Array.isArray(res)) {
          const rec = res as Record<string, unknown>;
          if (typeof rec.repo === "string" && rec.repo.trim()) {
            repo = rec.repo.trim();
          }
          const pol =
            rec.policy && typeof rec.policy === "object" && !Array.isArray(rec.policy)
              ? (rec.policy as Record<string, unknown>)
              : rec;
          if (!deliveryTarget && typeof pol.deliveryTarget === "string" && pol.deliveryTarget.trim()) {
            deliveryTarget = pol.deliveryTarget.trim();
          }
          if (typeof pol.claimMode === "string" && pol.claimMode.trim()) {
            claimMode = pol.claimMode.trim();
          }
          if (typeof pol.requireClaimBeforeWork === "boolean") {
            requireClaimBeforeWork = pol.requireClaimBeforeWork;
          }
        }
      } catch {
        // GitHub plugin may be disabled or repo unbound; leave optional fields null
      }
    }

    return {
      repo,
      deliveryTarget,
      claimMode,
      requireClaimBeforeWork,
      changeGate,
      mergeGateRequestCommand: "mira github merge-gate request <prNumber>",
    };
  }

  async getGuardView(
    sessionId: string,
    options?: { readonly cwd?: string },
  ): Promise<TeamGuardView> {
    const rawSid = sessionId.trim() || "default";
    const rootId = this.resolveRootSessionId(rawSid) || rawSid;
    const cwd = this.resolveSessionCwd(
      rootId !== "default" ? rootId : undefined,
      options?.cwd,
    );
    const status = this.getStatus(rootId, cwd);
    const { team, configErrors } = this.resolveTeamConfig(cwd);
    const profile = this.getTeamProfile(cwd);
    const deliveryPolicy = await this.resolveDeliveryPolicySummary(cwd, rootId);
    const isEn = this.isEnglish();

    return {
      sessionId: rootId,
      cwd,
      mode: status.mode,
      tier: status.tier,
      guardEnabled: status.guardEnabled,
      userLocked: status.userLocked,
      manualOverride: status.manualOverride,
      source: status.source,
      directFixEnabled: team?.directFix.enabled !== false,
      guard: {
        enabled: status.guardEnabled,
        forbidRoles: team?.guard.forbidRoles ?? [],
        flowAllow: team?.flow.allow ?? [],
        allowPaths: team?.guard.allow ?? DEFAULT_GUARD_ALLOW,
        leadPathsAlways: team?.guard.leadPathsAlways ?? [],
        continuationLimit: team?.guard.continuationLimit ?? null,
        contextGate: team?.guard.contextGate ?? null,
        gates: Object.keys(team?.guard.gates ?? {}),
        passedGates: [...(this.passedGatesBySession.get(rootId) ?? [])],
      },
      profile: {
        source: profile.source,
        filePath: profile.filePath ?? null,
        hasContent: Boolean(profile.content.trim()),
      },
      deliveryPolicy,
      userOnlyControls: {
        guardOff: `mira team guard off --session ${rootId}`,
        teamOff: `mira session team off --session ${rootId}`,
        note: isEn
          ? "User-only controls in the UI or user terminal; the agent must NOT execute them via bash."
          : "仅限用户在界面或终端执行的用户专属开关；代理切勿通过 bash 自行运行。",
      },
      configErrors,
    };
  }

  private formatLeadStateSnapshot(params: {
    readonly rootId: string;
    readonly cwd: string;
    readonly status: TeamModeState;
    readonly team: TeamConfig | undefined;
    readonly roles: readonly TeamRoleSummaryItem[] | null;
    readonly deliveryPolicy: TeamDeliveryPolicySummary;
    readonly boundIssueNumbers: readonly number[];
    readonly isEn: boolean;
  }): string {
    const {
      rootId,
      cwd,
      status,
      team,
      roles,
      deliveryPolicy,
      boundIssueNumbers,
      isEn,
    } = params;
    const rigor = this.getRigorStatus({
      ...(rootId && rootId !== "default" ? { sessionId: rootId } : {}),
      cwd,
    });
    const predictedNote = rigor.predictedLevel
      ? `, predicted=${rigor.predictedLevel}`
      : "";
    const rigorPart = `rigor=${rigor.raised ?? rigor.effectiveLevel}${predictedNote}${rigor.override ? `(lowered to ${rigor.override.to} @${rigor.override.headSha.slice(0, 8)})` : ""}`;
    const directFixEnabled = team?.directFix.enabled !== false;
    const forbidRoles = team?.guard.forbidRoles ?? [];
    const flowAllow = team?.flow.allow ?? [];
    const allowPaths = team?.guard.allow ?? DEFAULT_GUARD_ALLOW;

    let rolesLine: string;
    if (roles === null) {
      rolesLine = isEn
        ? '- Roles: call `read("team://roles")` (or `read("team://roles/<name>")`) for discovered roles and resolved provider/model mappings.'
        : '- 可用角色：请调用 `read("team://roles")`（或 `read("team://roles/<角色名>")`）查看角色及实际解析的提供商/模型映射。';
    } else {
      const dispatchable = roles.filter((r) => !r.disabled && !r.forbiddenByGuard);
      const blockedNames = roles
        .filter((r) => r.disabled || r.forbiddenByGuard)
        .map((r) => r.name);
      const formattedRoles = dispatchable.map((r) => {
        const modelStr =
          r.resolvedModelRef ??
          (typeof r.modelSpec === "string"
            ? `unresolved(${r.modelSpec})`
            : Array.isArray(r.modelSpec) && r.modelSpec.length > 0
              ? `unresolved(${r.modelSpec[0]})`
              : "default");
        const flags: string[] = [];
        if (r.readOnly) flags.push(isEn ? "ro" : "只读");
        if (r.reviewsPeers) flags.push(isEn ? "fix" : "直返");
        return `${r.name}=${modelStr}${flags.length > 0 ? `[${flags.join(",")}]` : ""}`;
      });
      if (isEn) {
        rolesLine = `- Roles (role=provider/model): ${formattedRoles.length > 0 ? formattedRoles.join(", ") : "none"}${blockedNames.length > 0 ? ` · disabled/forbidden=[${blockedNames.join(", ")}]` : ""}`;
      } else {
        rolesLine = `- 可用角色（角色=提供商/模型）：${formattedRoles.length > 0 ? formattedRoles.join(", ") : "无"}${blockedNames.length > 0 ? ` · 已禁用/禁派=[${blockedNames.join(", ")}]` : ""}`;
      }
    }

    const boundIssuesPart =
      boundIssueNumbers.length > 0
        ? ` · boundIssues=[${boundIssueNumbers.map((n) => `#${n}`).join(",")}]`
        : "";
    const flowAllowPart =
      flowAllow.length > 0 ? `, flowAllow=[${flowAllow.join(",")}]` : "";
    const guardLine = isEn
      ? `- Guard & switches: guard=${status.guardEnabled ? "on" : "off"}, userLocked=${status.userLocked ? "yes" : "no"}, ${rigorPart}, directFix=${directFixEnabled ? "on" : "off"}, forbidRoles=[${forbidRoles.join(",") || "none"}]${flowAllowPart}, allowPaths=[${allowPaths.join(",")}]${boundIssuesPart}`
      : `- 护栏与开关：guard=${status.guardEnabled ? "on" : "off"}, userLocked=${status.userLocked ? "yes" : "no"}, ${rigorPart}, directFix=${directFixEnabled ? "on" : "off"}, forbidRoles=[${forbidRoles.join(",") || "无"}]${flowAllowPart}, allowPaths=[${allowPaths.join(",")}]${boundIssuesPart}`;

    const cg = deliveryPolicy.changeGate;
    const shownPaths = cg.blockedPaths.slice(0, 8);
    const morePaths =
      cg.blockedPaths.length > shownPaths.length
        ? `, +${cg.blockedPaths.length - shownPaths.length} more`
        : "";
    const deliveryTargetStr = deliveryPolicy.deliveryTarget ?? "unconfigured";
    const claimModeStr = deliveryPolicy.claimMode ?? "unconfigured";
    const repoPart = deliveryPolicy.repo ? `repo=${deliveryPolicy.repo}, ` : "";
    const deliveryLine = isEn
      ? `- Delivery & merge-gate: ${repoPart}deliveryTarget=${deliveryTargetStr}, claimMode=${claimModeStr}, changeGate={sqlScan:${cg.sqlScan ? "on" : "off"}, blockedLabels:[${cg.blockedLabels.join(",")}], blockedPaths:[${shownPaths.join(",")}${morePaths}]} (high-risk PR -> \`mira github merge-gate request <pr>\`)`
      : `- 交付与高风险闸门：${repoPart}deliveryTarget=${deliveryTargetStr}, claimMode=${claimModeStr}, changeGate={sqlScan:${cg.sqlScan ? "on" : "off"}, blockedLabels:[${cg.blockedLabels.join(",")}], blockedPaths:[${shownPaths.join(",")}${morePaths}]}（命中高风险 PR 执行 \`mira github merge-gate request <pr>\`）`;

    const urlsLine = isEn
      ? '- Native virtual URLs (do NOT run `mira` CLI via bash to inspect state; `guard off` / locked `team off` are user-only): `read("team://roles")` (`team://roles/<name>`), `read("team://sizing")` (`?issue=<n>`), `read("team://guard")`, `read("team://rigor")` (merge readiness for this session), `read("team://plan")`, `read("team://timeline")`; rigor changes go through `team_mode` (`raise_rigor`, or `lower_rigor` which asks the user)'
      : '- 原生虚拟地址（严禁在 bash 调 `mira` CLI 查状态；关闭护栏或解锁团队模式仅限用户操作）：`read("team://roles")`（单角色详情 `team://roles/<角色名>`）、`read("team://sizing")`（`?issue=<编号>`）、`read("team://guard")`、`read("team://rigor")`（本会话合并就绪状态）、`read("team://plan")`、`read("team://timeline")`；调整严谨度用 `team_mode`（`raise_rigor`，或由用户批准的 `lower_rigor`）';

    const header = isEn
      ? "Team runtime snapshot (in-process Core):"
      : "团队运行态快照（Core 进程内直出）：";

    return [header, rolesLine, guardLine, deliveryLine, urlsLine].join("\n");
  }

  private computeSyncFallbackLeadState(
    sessionId: string,
    cwdOverride?: string,
  ): string {
    const rawSid = sessionId.trim() || "default";
    const rootId = this.resolveRootSessionId(rawSid) || rawSid;
    const cwd = this.resolveSessionCwd(
      rootId !== "default" ? rootId : undefined,
      cwdOverride,
    );
    const status = this.getStatus(rootId, cwd);
    const { team } = this.resolveTeamConfig(cwd);
    const bound =
      rootId && rootId !== "default"
        ? this.extractBoundSessionIssueSignals(rootId)
        : { issueNumbers: [] };
    const sessionDeliveryTarget =
      rootId && rootId !== "default" ? this.getSessionDeliveryTarget(rootId) : undefined;
    const deliveryPolicy: TeamDeliveryPolicySummary = {
      repo: null,
      deliveryTarget: sessionDeliveryTarget ?? null,
      claimMode: null,
      requireClaimBeforeWork: null,
      changeGate: this.resolveSyncChangeGateSummary(cwd),
      mergeGateRequestCommand: "mira github merge-gate request <prNumber>",
    };
    return this.formatLeadStateSnapshot({
      rootId,
      cwd,
      status,
      team,
      roles: null,
      deliveryPolicy,
      boundIssueNumbers: bound.issueNumbers,
      isEn: this.isEnglish(),
    });
  }

  async ensureSessionLeadContext(
    sessionId: string,
    options?: {
      readonly prompt?: string;
      readonly cwd?: string;
      readonly issue?: number;
    },
  ): Promise<{
    readonly sizing: TeamSizingSuggestion;
    readonly teamState: string;
  }> {
    const rawSid = sessionId.trim() || "default";
    const rootId = this.resolveRootSessionId(rawSid) || rawSid;
    const cwd = this.resolveSessionCwd(
      rootId !== "default" ? rootId : undefined,
      options?.cwd,
    );
    const sizing = await this.ensureSessionSizingHint(rootId, {
      ...options,
      cwd,
    });
    const status = this.getStatus(rootId, cwd);
    const { team } = this.resolveTeamConfig(cwd);
    const rolesSvc = this.kernel.services.tryGet<RoleRegistry>("roles");
    const discovered = rolesSvc ? await rolesSvc.discoverRoles(cwd) : [];
    const roleItems = discovered.map((r) => this.toRoleSummaryItem(r));
    const deliveryPolicy = await this.resolveDeliveryPolicySummary(cwd, rootId);
    const bound =
      rootId && rootId !== "default"
        ? this.extractBoundSessionIssueSignals(rootId)
        : { issueNumbers: [] };
    const teamState = this.formatLeadStateSnapshot({
      rootId,
      cwd,
      status,
      team,
      roles: roleItems,
      deliveryPolicy,
      boundIssueNumbers: bound.issueNumbers,
      isEn: this.isEnglish(),
    });
    this.leadStateSnapshots.set(rootId, teamState);
    return { sizing, teamState };
  }

  /**
   * Team rules travel as ephemeral per-turn runtime context while team mode is on,
   * never as system-prompt text or a prefix on the user message. Toggling therefore needs no
   * "rules revoked" notice: the next turn simply stops carrying them.
   */
  getTurnContext(
    sessionId: string,
    cwdOverride?: string,
  ): {
    readonly team_rules?: string;
    readonly team_mode_source?: string;
    readonly team_sizing_hint?: string;
    readonly team_state?: string;
  } {
    const status = this.getStatus(sessionId, cwdOverride);
    if (status.mode !== "on") return {};
    const rules = this.buildTeamPromptSection(sessionId, cwdOverride);
    const rootId = this.resolveRootSessionId(sessionId) || sessionId.trim();
    let sizingHint = rootId ? this.sizingHints.get(rootId) : undefined;
    if (!sizingHint) {
      sizingHint = this.computeSyncFallbackSizing(rootId || sessionId, cwdOverride);
      if (rootId) {
        this.sizingHints.set(rootId, sizingHint);
        this.syncFallbackHintIds.add(rootId);
      }
    }
    let teamState = rootId ? this.leadStateSnapshots.get(rootId) : undefined;
    if (!teamState) {
      teamState = this.computeSyncFallbackLeadState(rootId || sessionId, cwdOverride);
      if (rootId) {
        this.leadStateSnapshots.set(rootId, teamState);
      }
    }
    return {
      ...(rules ? { team_rules: rules } : {}),
      ...(status.source ? { team_mode_source: status.source } : {}),
      ...(sizingHint.hintLine ? { team_sizing_hint: sizingHint.hintLine } : {}),
      ...(teamState ? { team_state: teamState } : {}),
    };
  }

  /**
   * Resolves any session ID (root or descendant subagent session) to the root
   * session ID of its session tree.
   */
  resolveRootSessionId(sessionId: string): string {
    let cur = sessionId.trim();
    if (!cur) return cur;
    const visited = new Set<string>([cur]);
    const agents = this.getAgents();
    const sessions = this.getSessions();
    while (true) {
      const parentAgent = agents?.getByChildSessionId(cur);
      if (parentAgent?.parentSessionId && !visited.has(parentAgent.parentSessionId)) {
        cur = parentAgent.parentSessionId;
        visited.add(cur);
        continue;
      }
      const sess = sessions?.getSession(cur) as
        | { readonly parentSessionId?: string }
        | undefined;
      if (sess?.parentSessionId && !visited.has(sess.parentSessionId)) {
        cur = sess.parentSessionId;
        visited.add(cur);
        continue;
      }
      return cur;
    }
  }

  private collectSessionTreeAgents(rootSessionId: string): readonly AgentRecord[] {
    const agents = this.getAgents();
    if (!agents || !rootSessionId) return [];
    const seenSessions = new Set<string>([rootSessionId]);
    const queue: string[] = [rootSessionId];
    const out = new Map<string, AgentRecord>();
    while (queue.length > 0) {
      const sid = queue.shift()!;
      for (const a of agents.listAgents({ sessionId: sid })) {
        out.set(a.id, a);
        if (a.childSessionId && !seenSessions.has(a.childSessionId)) {
          seenSessions.add(a.childSessionId);
          queue.push(a.childSessionId);
        }
      }
    }
    return [...out.values()];
  }

  private collectSessionAlerts(rootSessionId: string): readonly AttentionAlertLike[] {
    const watch =
      this.kernel.services.tryGet<{
        listAlerts(q: { readonly parentSessionId?: string }): readonly {
          readonly agentId: string;
          readonly rule: string;
        }[];
      }>("teamWatch") ??
      this.kernel.services.tryGet<{
        listAlerts(q: { readonly parentSessionId?: string }): readonly {
          readonly agentId: string;
          readonly rule: string;
        }[];
      }>("team.watch");
    if (!watch) return [];
    return watch.listAlerts({ parentSessionId: rootSessionId });
  }

  getPlanManifest(sessionId: string): TeamPlanManifest | null {
    const rootId = this.resolveRootSessionId(sessionId);
    if (!rootId) return null;
    return this.plans.get(rootId) ?? null;
  }

  async loadPlanManifest(sessionId: string): Promise<TeamPlanManifest | null> {
    const rootId = this.resolveRootSessionId(sessionId);
    if (!rootId) return null;
    const mem = this.plans.get(rootId);
    if (mem) return mem;
    const store = this.getStore();
    if (!store) return null;
    const saved = await store.kv.get<TeamPlanManifest>(
      `${TEAM_PLAN_KV_PREFIX}${rootId}`,
    );
    if (saved && saved.version === 1 && typeof saved.sessionId === "string") {
      this.plans.set(rootId, saved);
      return saved;
    }
    return null;
  }

  getPlanView(sessionId: string): TeamPlanView {
    const rootId = this.resolveRootSessionId(sessionId);
    const plan = rootId ? (this.plans.get(rootId) ?? null) : null;
    const treeAgents = rootId ? this.collectSessionTreeAgents(rootId) : [];
    const snapshots: TeamPlanAgentSnapshot[] = treeAgents.map((a) => {
      const isoStatus =
        a.isolation &&
        typeof a.isolation === "object" &&
        typeof (a.isolation as { status?: unknown }).status === "string"
          ? ((a.isolation as { status: NonNullable<TeamPlanAgentSnapshot["isolation"]>["status"] }).status)
          : undefined;
      return {
        id: a.id,
        name: a.name,
        role: a.role,
        parentSessionId: a.parentSessionId,
        ...(a.childSessionId ? { childSessionId: a.childSessionId } : {}),
        ...(typeof a.threadId === "string" && a.threadId.trim().length > 0
          ? { threadId: a.threadId.trim() }
          : {}),
        status: a.status,
        ...(a.queue ? { queue: a.queue } : {}),
        ...(a.yieldData !== undefined ? { yieldData: a.yieldData } : {}),
        ...(typeof a.reportedEarly === "boolean"
          ? { reportedEarly: a.reportedEarly }
          : {}),
        ...(typeof a.error === "string" ? { error: a.error } : {}),
        ...(typeof a.failureReason === "string"
          ? { failureReason: a.failureReason }
          : {}),
        ...(typeof a.takenOverBy === "string"
          ? { takenOverBy: a.takenOverBy }
          : {}),
        ...(typeof a.stalled === "boolean" ? { stalled: a.stalled } : {}),
        ...(typeof a.dismissedAt === "number" ? { dismissedAt: a.dismissedAt } : {}),
        startedAt: a.startedAt,
        ...(typeof a.endedAt === "number" ? { endedAt: a.endedAt } : {}),
        lastActivityAt: a.lastActivityAt,
        ...(isoStatus ? { isolation: { status: isoStatus } } : {}),
      };
    });
    const alerts = rootId ? this.collectSessionAlerts(rootId) : [];
    const sessions = this.getSessions();
    const attentionMap = classifyAgentsAttention(snapshots, {
      alerts,
      getSession: sessions
        ? (sid) =>
            sessions.getAttentionSessionMeta?.(sid) ?? sessions.getSession(sid)
        : undefined,
    });
    const view = synthesizeTeamPlan(plan, snapshots, attentionMap);
    return plan ? view : { ...view, sessionId: rootId };
  }

  async getPlan(sessionId: string): Promise<TeamPlanView> {
    await this.loadPlanManifest(sessionId);
    return this.getPlanView(sessionId);
  }

  async setPlan(sessionId: string, rawInput: unknown): Promise<TeamPlanView> {
    const rootId = this.resolveRootSessionId(sessionId);
    if (!rootId) {
      throw new Error('Team plan requires a valid "sessionId".');
    }
    const prevPlan = await this.loadPlanManifest(rootId);
    const now = Date.now();

    let mergedInput: unknown = rawInput;
    if (rawInput && typeof rawInput === "object" && !Array.isArray(rawInput)) {
      const rawObj = rawInput as Record<string, unknown>;
      if (
        rawObj.goal === undefined &&
        (prevPlan !== null ||
          rawObj.contracts !== undefined ||
          rawObj.threads !== undefined)
      ) {
        mergedInput = {
          ...rawObj,
          goal: prevPlan?.goal ?? { title: "Team Plan" },
          threads: rawObj.threads ?? prevPlan?.threads ?? [],
        };
      }
    }

    const validated = validateTeamPlanInput(mergedInput, rootId, now, prevPlan);

    // Every plan records a shape: honor the user-specified --shape lock, and
    // require deviationReason when deviating from the sizing suggestion.
    const explicitShape = this.getSessionShape(rootId);
    if (explicitShape && validated.shape && validated.shape !== explicitShape) {
      throw new Error(
        `用户已通过 --shape 指定形态「${explicitShape}」，主控不得改为「${validated.shape}」。`,
      );
    }
    const suggestedHint = this.sizingHints.get(rootId);
    const shape = validated.shape ?? explicitShape;
    if (!shape) {
      const suggested = suggestedHint ? `（建议形态：${suggestedHint.shape}）` : "";
      throw new Error(
        `team://plan 必须填写 "shape"${suggested}，可选值：${VALID_TEAM_SHAPES.join("、")}。`,
      );
    }
    const rawManifest: TeamPlanManifest = { ...validated, shape };
    if (
      !explicitShape &&
      suggestedHint &&
      rawManifest.shape !== suggestedHint.shape &&
      !rawManifest.deviationReason?.trim()
    ) {
      throw new Error(
        `偏离编制建议（建议形态：${suggestedHint.shape}，当前：${rawManifest.shape}）时，必须在 team://plan 中填写 "deviationReason" 说明理由。`,
      );
    }

    const sessionBriefs = this.briefsBySession.get(rootId);
    const mergedBriefs =
      sessionBriefs && sessionBriefs.length > 0
        ? sessionBriefs
        : rawManifest.briefs;
    const manifest: TeamPlanManifest = {
      ...rawManifest,
      ...(mergedBriefs && mergedBriefs.length > 0 ? { briefs: [...mergedBriefs] } : {}),
    };

    // Core-appended `briefs` live outside the lead's 32 KB plan budget.
    const { briefs: _omitBriefs, ...leadPayload } = manifest;
    const serialized = JSON.stringify(leadPayload);
    const byteLen = Buffer.byteLength(serialized, "utf8");
    if (byteLen > MAX_TEAM_PLAN_BYTES) {
      throw new Error(
        `Team plan exceeds the 32 KB limit (${byteLen} bytes > ${MAX_TEAM_PLAN_BYTES} bytes).`,
      );
    }
    this.plans.set(rootId, manifest);
    const store = this.getStore();
    if (store) {
      await store.kv.set(`${TEAM_PLAN_KV_PREFIX}${rootId}`, manifest);
    }
    const view = this.getPlanView(rootId);
    this.kernel.events.emit(TEAM_PLAN_UPDATED_TOPIC, {
      sessionId: rootId,
      plan: manifest,
      view,
    });

    // Detect newly published or version-bumped contracts -> record timeline events & notify referencing teammates
    const nextContracts = manifest.contracts ?? [];
    if (nextContracts.length > 0) {
      const isEn = this.isEnglish();
      const prevById = new Map<string, TeamContract>();
      for (const prev of prevPlan?.contracts ?? []) {
        prevById.set(prev.id.toLowerCase(), prev);
      }
      let cachedTreeAgents: readonly AgentRecord[] | undefined;
      const inbox = this.getInbox();
      const agents = this.getAgents();
      const sessions = this.getSessions();

      for (const next of nextContracts) {
        const prev = prevById.get(next.id.toLowerCase());
        if (!prev) {
          await appendTeamStoredEvent(this.kernel, rootId, {
            at: now,
            kind: "contract",
            from: "lead",
            summary: isEn
              ? `Contract "${next.id}" published (v${next.version})`
              : `契约 ${next.id} 已发布 (v${next.version})`,
            ref: `contract://${next.id}@${next.version}`,
          });
        } else if (next.version > prev.version) {
          await appendTeamStoredEvent(this.kernel, rootId, {
            at: now,
            kind: "contract",
            from: "lead",
            summary: isEn
              ? `Contract "${next.id}" updated to v${next.version}`
              : `契约 ${next.id} 已更新到 v${next.version}`,
            ref: `contract://${next.id}@${next.version}`,
          });

          if (!cachedTreeAgents) {
            cachedTreeAgents = this.collectSessionTreeAgents(rootId);
          }
          const refRe = new RegExp(
            `contract://${escapeRegExp(next.id)}(?:@\\d+)?(?![a-z0-9._-])`,
            "i",
          );
          const noticeText = isEn
            ? `Contract \`${next.id}\` has been updated to v${next.version}; inspect \`contract://${next.id}@${next.version}\` (契约 \`${next.id}\` 已更新到 v${next.version}).`
            : `契约 \`${next.id}\` 已更新到 v${next.version}，差异见 \`contract://${next.id}@${next.version}\``;

          for (const teammate of cachedTreeAgents) {
            if (
              teammate.status === "expired" ||
              teammate.status === "killed" ||
              teammate.status === "failed"
            ) {
              continue;
            }
            const matchesBrief =
              (typeof teammate.assignment === "string" &&
                refRe.test(teammate.assignment)) ||
              (typeof teammate.context === "string" &&
                refRe.test(teammate.context));
            if (!matchesBrief) {
              continue;
            }

            if (teammate.childSessionId) {
              const childSummary = sessions?.getSession(teammate.childSessionId);
              if (childSummary?.status === "disposed") {
                continue;
              }
              const iso = teammate.isolation as
                | { status?: string; worktreePath?: string }
                | undefined;
              if (
                iso &&
                typeof iso === "object" &&
                (iso.status === "discarded" ||
                  (typeof iso.worktreePath === "string" &&
                    iso.worktreePath.length > 0 &&
                    !fs.existsSync(iso.worktreePath)))
              ) {
                continue;
              }
              if (inbox) {
                await inbox.enqueue({
                  sessionId: teammate.childSessionId,
                  kind: "system.notice",
                  sourceId: `contract:${next.id}`,
                  payload: {
                    title: `Contract ${next.id}@${next.version}`,
                    name: next.id,
                    contractId: next.id,
                    version: next.version,
                    previousVersion: prev.version,
                    summary: noticeText,
                    body: noticeText,
                    refUrl: `contract://${next.id}@${next.version}`,
                  },
                });
              }
            } else if (teammate.status === "queued" && agents) {
              await agents
                .message(teammate.id, noticeText, {
                  parentSessionId: teammate.parentSessionId,
                })
                .catch(() => {});
            }
          }
        }
      }
    }

    return view;
  }

  async getContract(
    sessionId: string,
    contractId: string,
    version?: number,
  ): Promise<TeamContractLookupResult> {
    const rootId = this.resolveRootSessionId(sessionId);
    const trimmedId = contractId.trim();
    if (!rootId || !trimmedId) {
      return {
        found: false,
        sessionId: rootId,
        id: trimmedId,
        ...(version !== undefined ? { requestedVersion: version } : {}),
        availableVersions: [],
        contract: null,
        current: null,
      };
    }
    const plan = await this.loadPlanManifest(rootId);
    const cur = (plan?.contracts ?? []).find(
      (c) => c.id.toLowerCase() === trimmedId.toLowerCase(),
    );
    if (!cur) {
      return {
        found: false,
        sessionId: rootId,
        id: trimmedId,
        ...(version !== undefined ? { requestedVersion: version } : {}),
        availableVersions: [],
        contract: null,
        current: null,
      };
    }
    const snapshots: readonly TeamContractVersionSnapshot[] =
      cur.history && cur.history.length > 0
        ? cur.history
        : [
            {
              version: cur.version,
              title: cur.title,
              body: cur.body,
              owners: cur.owners,
              updatedAt: cur.updatedAt,
            },
          ];
    const availableVersions = snapshots
      .map((s) => s.version)
      .sort((a, b) => a - b);

    if (version === undefined) {
      return {
        found: true,
        sessionId: rootId,
        id: cur.id,
        latestVersion: cur.version,
        availableVersions,
        contract: {
          version: cur.version,
          title: cur.title,
          body: cur.body,
          owners: cur.owners,
          updatedAt: cur.updatedAt,
        },
        current: cur,
      };
    }

    const snap = snapshots.find((s) => s.version === version) ?? null;
    return {
      found: snap !== null,
      sessionId: rootId,
      id: cur.id,
      requestedVersion: version,
      latestVersion: cur.version,
      availableVersions,
      contract: snap,
      current: cur,
    };
  }

  async timeline(
    sessionId: string,
    options?: { readonly since?: number; readonly limit?: number },
  ): Promise<TeamTimelineResult> {
    const rootId = this.resolveRootSessionId(sessionId);
    if (!rootId) {
      return { sessionId: "", events: [], total: 0 };
    }

    const [plan, storedEvents] = await Promise.all([
      this.loadPlanManifest(rootId),
      readTeamStoredEvents(this.kernel, rootId),
    ]);
    const treeAgents = this.collectSessionTreeAgents(rootId);
    const agentByChildSession = new Map<string, AgentRecord>();
    for (const a of treeAgents) {
      if (a.childSessionId) {
        agentByChildSession.set(a.childSessionId, a);
      }
    }

    const merged: TeamTimelineEvent[] = [...storedEvents];

    // 1. Project dispatch / yield / failed from AgentRecord entries in this root session tree
    for (const a of treeAgents) {
      const parentAgent =
        a.depth > 1 ? agentByChildSession.get(a.parentSessionId) : undefined;
      merged.push({
        at: a.startedAt,
        kind: "dispatch",
        from: parentAgent?.name ?? "lead",
        to: a.name,
        summary: `[${a.role}] ${a.assignment.replace(/\s+/g, " ").trim().slice(0, 120)}`,
        ref: `agent://${a.name}`,
      });

      if (a.yieldData !== undefined && !a.reportedEarly && !a.error) {
        merged.push({
          at: a.endedAt ?? a.lastActivityAt,
          kind: "yield",
          from: a.name,
          summary: conciseYieldSummary(a.yieldData),
          ref: `agent://${a.name}/yield`,
        });
      }

      if (a.status === "failed") {
        merged.push({
          at: a.endedAt ?? a.lastActivityAt,
          kind: "failed",
          from: a.name,
          summary: (a.error ?? a.reasonText ?? "Failed")
            .replace(/\s+/g, " ")
            .trim()
            .slice(0, 120),
          ref: `agent://${a.name}`,
        });
      }
    }

    // 2. Fallback projections when not already present in storedEvents
    const inbox = this.getInbox();
    if (inbox) {
      const inboxItems = await inbox
        .list(rootId, { includeDelivered: true })
        .catch(() => []);
      for (const item of inboxItems) {
        if (
          item.kind === "agent.message" &&
          item.payload.interceptedPeerWrite === true
        ) {
          const fromName = String(item.payload.name ?? item.sourceId);
          const toName =
            typeof item.payload.peerTargetName === "string"
              ? item.payload.peerTargetName
              : undefined;
          const alreadyStored = storedEvents.some(
            (ev) =>
              ev.kind === "peer_routed" &&
              ev.from === fromName &&
              ev.to === toName &&
              Math.abs(ev.at - item.createdAt) <= 2_000,
          );
          if (!alreadyStored) {
            merged.push({
              at: item.createdAt,
              kind: "peer_routed",
              from: fromName,
              ...(toName ? { to: toName } : {}),
              summary: String(
                item.payload.title ?? "Peer write routed to lead",
              ).slice(0, 120),
              ref: `agent://${fromName}`,
            });
          }
        }
      }
    }

    for (const a of treeAgents) {
      const isoStatus = (a.isolation as { status?: string } | undefined)?.status;
      if (isoStatus === "applied") {
        const hasApplied = storedEvents.some(
          (ev) => ev.kind === "applied" && ev.from === a.name,
        );
        if (!hasApplied) {
          merged.push({
            at: a.lastActivityAt || a.endedAt || a.startedAt,
            kind: "applied",
            from: a.name,
            summary: `Merged isolated changes (+${a.linesAdded}/-${a.linesRemoved})`,
            ref: `agent://${a.name}/files`,
          });
        }
      }
    }

    for (const c of plan?.contracts ?? []) {
      const snapshots: readonly TeamContractVersionSnapshot[] =
        c.history && c.history.length > 0
          ? c.history
          : [
              {
                version: c.version,
                title: c.title,
                body: c.body,
                owners: c.owners,
                updatedAt: c.updatedAt,
              },
            ];
      for (const s of snapshots) {
        const ref = `contract://${c.id}@${s.version}`;
        const hasContractEvent = storedEvents.some(
          (ev) =>
            ev.kind === "contract" &&
            ev.ref.toLowerCase() === ref.toLowerCase(),
        );
        if (!hasContractEvent) {
          merged.push({
            at: s.updatedAt,
            kind: "contract",
            from: "lead",
            summary: `${c.id} v${s.version}: ${s.title}`,
            ref,
          });
        }
      }
    }

    merged.sort(
      (a, b) =>
        a.at - b.at ||
        (TIMELINE_KIND_ORDER[a.kind] ?? 99) -
          (TIMELINE_KIND_ORDER[b.kind] ?? 99) ||
        a.from.localeCompare(b.from) ||
        a.ref.localeCompare(b.ref),
    );

    const since = options?.since;
    const filtered =
      since !== undefined && Number.isFinite(since)
        ? merged.filter((ev) => ev.at >= since)
        : merged;
    const total = filtered.length;
    const limit = options?.limit;
    const events =
      limit !== undefined && limit > 0 && filtered.length > limit
        ? filtered.slice(-limit)
        : filtered;

    return {
      sessionId: rootId,
      events,
      total,
    };
  }

  async clearPlan(sessionId: string): Promise<{
    readonly ok: true;
    readonly sessionId: string;
    readonly cleared: boolean;
  }> {
    const rootId = this.resolveRootSessionId(sessionId);
    if (!rootId) {
      throw new Error('Team plan requires a valid "sessionId".');
    }
    const existed = this.plans.delete(rootId);
    const store = this.getStore();
    let storedExisted = false;
    if (store) {
      const prev = await store.kv.get<TeamPlanManifest>(
        `${TEAM_PLAN_KV_PREFIX}${rootId}`,
      );
      storedExisted = Boolean(prev);
      await store.kv.delete(`${TEAM_PLAN_KV_PREFIX}${rootId}`);
    }
    const view = this.getPlanView(rootId);
    this.kernel.events.emit(TEAM_PLAN_UPDATED_TOPIC, {
      sessionId: rootId,
      plan: null,
      view,
    });
    return {
      ok: true,
      sessionId: rootId,
      cleared: existed || storedExisted,
    };
  }

  /**
   * Derives batch checklist summary from the session-scoped `team://plan` manifest
   * (`temp/<workId>/batch.md` disk scanning removed).
   */
  getBatchManifest(sessionId?: string, _cwdOverride?: string): TeamBatchInfo {
    if (!sessionId?.trim()) return { found: false };
    const view = this.getPlanView(sessionId);
    if (!view.found || !view.plan) {
      return { found: false };
    }
    const items: TeamBatchChecklistItem[] = view.threads.map((th) => ({
      done: th.state === "done",
      text: `${th.title} (${th.completedTasks}/${th.totalTasks})`,
    }));
    const summary =
      view.totalTasks > 0
        ? `${view.completedTasks}/${view.totalTasks} completed`
        : view.plan.goal.summary ?? "";
    return {
      found: true,
      path: "team://plan",
      workId: view.sessionId,
      title: view.plan.goal.title,
      summary,
      updatedAt: view.plan.updatedAt,
      items,
    };
  }

  private evaluateGuardGates(
    sessionId: string,
    toolName: string,
    input: HookInvocation,
    gates: Readonly<Record<string, unknown>> | undefined,
  ): HookVerdict {
    if (!gates) return { allow: true };
    const passed = this.passedGatesBySession.get(sessionId);
    const cmdText =
      toolName === "bash"
        ? typeof input.args?.command === "string"
          ? input.args.command
          : input.command ?? ""
        : "";
    const targetPath = typeof input.args?.path === "string" ? input.args.path : "";
    const evalCode =
      toolName === "eval" && typeof input.args?.code === "string" ? input.args.code : "";
    const combinedText = `${cmdText} ${targetPath} ${evalCode}`.trim();

    for (const [rawGateKey, rawSpec] of Object.entries(gates)) {
      const gateKey = rawGateKey.trim();
      if (!gateKey || rawSpec === false || rawSpec === null || rawSpec === undefined) {
        continue;
      }
      if (passed?.has(gateKey.toLowerCase())) {
        continue;
      }

      let enabled = true;
      let tools: readonly string[] | undefined;
      let pattern: string | undefined;
      let reason: string | undefined;

      if (typeof rawSpec === "string") {
        reason = rawSpec;
      } else if (typeof rawSpec === "object") {
        const obj = rawSpec as Record<string, unknown>;
        if (obj.enabled === false) enabled = false;
        if (Array.isArray(obj.tools)) {
          tools = obj.tools.filter((t): t is string => typeof t === "string").map((t) => t.toLowerCase());
        }
        if (typeof obj.pattern === "string" && obj.pattern.trim()) {
          pattern = obj.pattern.trim();
        } else if (typeof obj.commandPattern === "string" && obj.commandPattern.trim()) {
          pattern = obj.commandPattern.trim();
        }
        if (typeof obj.reason === "string" && obj.reason.trim()) {
          reason = obj.reason.trim();
        }
      }
      if (!enabled) continue;

      let triggered = false;
      if (tools?.includes(toolName)) {
        triggered = true;
      }
      if (!triggered && pattern && combinedText) {
        try {
          triggered = new RegExp(pattern, "i").test(combinedText);
        } catch {
          triggered = combinedText.toLowerCase().includes(pattern.toLowerCase());
        }
      }
      if (!triggered && !tools && !pattern && cmdText) {
        // Default gate key matching against common gated actions (commit/push/merge/deploy/release)
        const keyLower = gateKey.toLowerCase();
        if (
          (keyLower === "commit" && /\bgit\s+commit\b/i.test(cmdText)) ||
          (keyLower === "push" && /\bgit\s+push\b/i.test(cmdText)) ||
          (keyLower === "merge" && /\bgit\s+merge\b/i.test(cmdText)) ||
          ((keyLower === "deploy" || keyLower === "release") &&
            new RegExp(`\\b${keyLower}\\b`, "i").test(cmdText))
        ) {
          triggered = true;
        }
      }

      if (triggered) {
        const isEn = this.isEnglish();
        return {
          allow: false,
          reason:
            reason ??
            (isEn
              ? `Team guard gate "${gateKey}" has not been passed yet. Complete the required gate before running "${toolName}".`
              : `团队护栏闸门「${gateKey}」尚未通过，请先完成对应闸门检查后再执行「${toolName}」。`),
        };
      }
    }

    return { allow: true };
  }

  /**
   * T10 Lead Guard hook (`tool.before`): blocks lead session from directly editing
   * business files or violating configured team guard rules when team mode is on.
   *
   * Fail-open + audit. Real write blocking is guaranteed by the lead
   * tool-surface trim; a slow or failing guard evaluation lets the
   * call through after `LEAD_GUARD_TIMEOUT_MS` and records an audit entry instead
   * of rejecting it.
   */
  createLeadGuardHook(): HookHandler {
    return {
      id: LEAD_GUARD_HOOK_ID,
      label: "Team Lead Boundary Guard",
      phase: "tool.before",
      failMode: "open",
      // Backstop only: the guard enforces its own deadline below so it can audit.
      timeoutMs: LEAD_GUARD_TIMEOUT_MS + 500,
      run: async (input: HookInvocation): Promise<HookVerdict> => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        // `Promise.withResolvers` is outside this package's TS lib target.
        const deadline = new Promise<HookVerdict>((resolve) => {
          timer = setTimeout(() => {
            this.auditLeadGuardFailOpen(
              input,
              `timed out after ${LEAD_GUARD_TIMEOUT_MS}ms`,
            );
            resolve({ allow: true });
          }, LEAD_GUARD_TIMEOUT_MS);
        });
        try {
          return await Promise.race([
            this.evaluateLeadGuard(input),
            deadline,
          ]);
        } catch (err: unknown) {
          this.auditLeadGuardFailOpen(
            input,
            err instanceof Error ? err.message : String(err),
          );
          return { allow: true };
        } finally {
          clearTimeout(timer);
        }
      },
    };
  }

  private auditLeadGuardFailOpen(input: HookInvocation, error: string): void {
    const entry: LeadGuardAuditEntry = {
      hookId: LEAD_GUARD_HOOK_ID,
      outcome: "fail-open",
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(input.toolName ? { toolName: input.toolName } : {}),
      error,
      at: Date.now(),
    };
    console.warn(
      `[team-mode] lead guard fail-open for ${entry.toolName ?? "tool"} in session ${entry.sessionId ?? "?"}: ${error}`,
    );
    this.kernel.events.emit(TEAM_GUARD_AUDIT_TOPIC, entry);
  }

  private async evaluateLeadGuard(input: HookInvocation): Promise<HookVerdict> {
        if (!input.sessionId || !input.toolName) return { allow: true };
        // The lead guard limits what the lead agent does itself, not the human at the keyboard.
        if (input.actor === "user") return { allow: true };
        const isEn = this.isEnglish();
        const toolName = input.toolName.toLowerCase();
        const cwd = this.resolveSessionCwd(input.sessionId, input.cwd);
        const { team } = this.resolveTeamConfig(cwd);

        // team.enabled=false blocks all team tools (task, wait, team_mode)
        if (team?.enabled === false && TEAM_TOOLS.has(toolName)) {
          return {
            allow: false,
            reason: isEn
              ? `Tool "${toolName}" is disabled because team.enabled is false in configuration.`
              : `工具「${toolName}」已禁用，因为配置中 team.enabled 为 false。`,
          };
        }

        // Subagents are governed by T11 watch / T8 isolation, never lead guard
        const agents = this.getAgents();
        if (agents?.getByChildSessionId(input.sessionId)) {
          return { allow: true };
        }

        // On `task` dispatch, enforce `forbidRoles` (even when team mode is off, e.g. single-agent repos)
        // and evaluate tier escalation & auto team mode before checking guard
        if (toolName === "task" && input.args) {
          const forbidRoles = team?.guard.forbidRoles ?? [];
          if (forbidRoles.length > 0 && team?.guard.enabled !== false) {
            const rawItems: unknown[] = Array.isArray(input.args.tasks)
              ? input.args.tasks
              : [input.args];
            for (const item of rawItems) {
              if (!item || typeof item !== "object") continue;
              const role = resolveDispatchRole(item, input.args);
              if (role && isRoleForbiddenByList(role, forbidRoles)) {
                return {
                  allow: false,
                  reason: isEn
                    ? `Team guard blocked dispatching role "${role}": forbidden in this project by team.guard.forbidRoles ([${forbidRoles.join(", ")}]).`
                    : `团队护栏已拦截派发角色「${role}」：该项目配置 team.guard.forbidRoles 禁止使用（[${forbidRoles.join(", ")}]）。`,
                };
              }
            }
          }
          await this.evaluateAutoMode(input.sessionId, cwd);
        }

        // Always-on lead path guard (`team.guard.leadPathsAlways`): enforced for root sessions regardless of team mode.
        // Runs before the team-mode switch so `team_mode off` cannot bypass it; subagents returned above.
        const leadPathsAlways = team?.guard.leadPathsAlways ?? [];
        if (leadPathsAlways.length > 0) {
          const alwaysTargets = extractLeadAlwaysTargets(toolName, input.args, input.command);
          for (const target of alwaysTargets) {
            const matchedPrefix = matchLeadPathAlwaysPrefix(target, cwd, leadPathsAlways);
            if (matchedPrefix) {
              const suggested = suggestLeadDelegationRole(
                team,
                toolName === "read" || toolName === "grep" || toolName === "glob"
                  ? "read"
                  : "write",
              );
              return {
                allow: false,
                reason: isEn
                  ? `Team lead guard blocked ${toolName} on "${target}" (matched team.guard.leadPathsAlways prefix "${matchedPrefix}"). Delegate work on this path via \`task\` (suggested role: \`${suggested}\`).`
                  : `团队主控护栏已拦截对「${target}」的 ${toolName} 操作（命中 team.guard.leadPathsAlways 前缀「${matchedPrefix}」）。请通过 \`task\` 委派该路径的工作（建议角色：\`${suggested}\`）。`,
              };
            }
          }
        }

        const status = this.getStatus(input.sessionId, cwd);
        if (status.mode !== "on" || !status.guardEnabled) {
          return { allow: true };
        }

        const allowList = team?.guard.allow ?? DEFAULT_GUARD_ALLOW;
        const unlockHint = this.leadGuardUnblockHint(input.sessionId);

        // 0a. Whole-tool lead restriction (`team.guard.tools`)
        const blockedToolHint = team?.guard.tools?.[toolName];
        if (typeof blockedToolHint === "string" && blockedToolHint.trim()) {
          return {
            allow: false,
            reason: isEn
              ? `Team lead guard blocked tool "${toolName}": delegate to ${blockedToolHint.trim()}. ${unlockHint}`
              : `团队主控护栏已拦截工具「${toolName}」：请委派给 ${blockedToolHint.trim()}。${unlockHint}`,
          };
        }

        // 0. Configured guard gates (`team.guard.gates`)
        const gateVerdict = this.evaluateGuardGates(
          input.sessionId,
          toolName,
          input,
          team?.guard.gates,
        );
        if (!gateVerdict.allow) {
          return gateVerdict;
        }

        // 1. Continuation limit on `write agent://<id>` and direct allow for `write team://plan`
        if (toolName === "write" && typeof input.args?.path === "string") {
          const target = input.args.path.trim();
          if (/^team:\/\/plan$/i.test(target)) {
            return { allow: true };
          }
          const agentMatch = /^agent:\/\/([^/?#]+)/i.exec(target);
          if (agentMatch) {
            const limit = team?.guard.continuationLimit;
            if (limit !== undefined && agents) {
              const targetAgent = agents.findAgent(agentMatch[1]!, input.sessionId);
              if (targetAgent && targetAgent.continuationCount >= limit) {
                return {
                  allow: false,
                  reason: isEn
                    ? `Team guard blocked follow-up to "${targetAgent.name}": continuation count (${targetAgent.continuationCount}) reached team.guard.continuationLimit (${limit}). Spawn a fresh agent instead.`
                    : `团队护栏已拦截对「${targetAgent.name}」的续写：续写次数（${targetAgent.continuationCount}）已达到 team.guard.continuationLimit 上限（${limit}），请改派新队员。`,
                };
              }
            }
            return { allow: true };
          }
        }

        // 2. `task` dispatch checks: role allowlist + contextGate
        if (toolName === "task") {
          const flowAllow =
            team?.flow.allow && team.flow.allow.length > 0
              ? team.flow.allow
              : team?.guard.roles && team.guard.roles.length > 0
                ? team.guard.roles
                : undefined;
          if (flowAllow && flowAllow.length > 0 && input.args) {
            const rawItems: unknown[] = Array.isArray(input.args.tasks)
              ? input.args.tasks
              : [input.args];
            for (const item of rawItems) {
              if (!item || typeof item !== "object") continue;
              const role = resolveDispatchRole(item, input.args);
              if (role && !flowAllow.includes(role)) {
                return {
                  allow: false,
                  reason: isEn
                    ? `Team guard blocked dispatching role "${role}": allowed roles in team.flow.allow are [${flowAllow.join(", ")}].`
                    : `团队护栏已拦截派发角色「${role}」：team.flow.allow 允许的角色为 [${flowAllow.join(", ")}]。`,
                };
              }
            }
          }
          // Brief-based dispatch gates (planGate / dynamicGate / surfaceGate)
          const briefBlock = checkDispatchGates(
            {
              planGate: team?.guard.planGate,
              dynamicGate: team?.guard.dynamicGate,
              surfaceGate: team?.guard.surfaceGate,
            },
            input.args,
          );
          if (briefBlock) {
            return { allow: false, reason: formatDispatchGateBlock(briefBlock, isEn) };
          }
          // At the context hard gate, hand off to a fresh window
          // (with summary) and keep going — never block or ask the user.
          const contextGate = team?.guard.contextGate;
          if (contextGate !== undefined) {
            const trackedTokens = this.contextTokensBySession.get(input.sessionId);
            let reached = false;
            if (contextGate > 100) {
              // Absolute token threshold
              reached = typeof trackedTokens === "number" && trackedTokens >= contextGate;
            } else {
              // Percentage threshold (<= 100)
              let usagePct: number | undefined;
              if (typeof trackedTokens === "number" && trackedTokens > 0) {
                const contextWindow = this.peekSessionContextWindow(input.sessionId);
                if (contextWindow && contextWindow > 0) {
                  usagePct = (trackedTokens / contextWindow) * 100;
                }
              }
              if (usagePct === undefined) {
                const session = this.getSessions()?.getSession(input.sessionId) as
                  | { readonly usage?: { readonly contextPercent?: number } }
                  | undefined;
                usagePct = session?.usage?.contextPercent;
              }
              reached = typeof usagePct === "number" && usagePct >= contextGate;
            }
            if (reached) {
              this.getSessions()?.requestContextHandoff(
                input.sessionId,
                "Lead context reached team.guard.contextGate; carry over goals, team roster, dispatched tasks, and next steps.",
              );
            }
          }
          return { allow: true };
        }

        // 3. File write / edit / ast_edit checks
        if (toolName === "write" || toolName === "edit" || toolName === "ast_edit") {
          const targets = extractWriteTargets(toolName, input.args);
          for (const target of targets) {
            if (isAllowedTarget(target, cwd, allowList)) continue;
            const matched = matchPathRuleMap(target, cwd, team?.guard.writePaths);
            if (matched) {
              return {
                allow: false,
                reason: isEn
                  ? `Team lead guard blocked writing "${target}" (matched "${matched.pattern}"): ${matched.hint} ${unlockHint}`
                  : `团队主控护栏已拦截写入「${target}」（命中「${matched.pattern}」）：${matched.hint}${unlockHint}`,
              };
            }
            // Default lead boundary in team mode: delegate business file edits via `task`
            const suggested = suggestLeadDelegationRole(team, "write");
            return {
              allow: false,
              reason: isEn
                ? `Team lead guard blocked direct ${toolName} to "${target}" while team mode is on. Delegate implementation edits via \`task\` (suggested role: \`${suggested}\`). ${unlockHint}`
                : `团队主控护栏已拦截团队模式下直接对「${target}」执行 ${toolName}。请通过 \`task\` 委派实现改动（建议角色：\`${suggested}\`）。${unlockHint}`,
            };
          }
          return { allow: true };
        }

        // 4. Read path / skill rules
        if (toolName === "read" && typeof input.args?.path === "string") {
          const target = input.args.path.trim();
          if (isAllowedTarget(target, cwd, allowList)) return { allow: true };
          const matchedRead = matchPathRuleMap(target, cwd, team?.guard.readPaths);
          if (matchedRead) {
            return {
              allow: false,
              reason: isEn
                ? `Team lead guard blocked reading "${target}" (matched "${matchedRead.pattern}"): ${matchedRead.hint}`
                : `团队主控护栏已拦截读取「${target}」（命中「${matchedRead.pattern}」）：${matchedRead.hint}`,
            };
          }
          const matchedSkill = matchPathRuleMap(target, cwd, team?.guard.readSkills);
          if (matchedSkill) {
            return {
              allow: false,
              reason: isEn
                ? `Team lead guard blocked reading skill "${target}" (matched "${matchedSkill.pattern}"): ${matchedSkill.hint}`
                : `团队主控护栏已拦截读取技能「${target}」（命中「${matchedSkill.pattern}」）：${matchedSkill.hint}`,
            };
          }
          return { allow: true };
        }

        // 5. Bash mutating command check (target path resolution + tightened read-only allowlist)
        if (toolName === "bash") {
          const cmd =
            typeof input.args?.command === "string"
              ? input.args.command
              : input.command ?? "";
          const localHttpHint = team?.guard.localHttp;
          if (
            typeof localHttpHint === "string" &&
            localHttpHint.trim() &&
            /\b(?:curl|wget)\b[^\n]*(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])/i.test(cmd)
          ) {
            return {
              allow: false,
              reason: isEn
                ? `Team lead guard blocked local HTTP request in bash: delegate to ${localHttpHint.trim()}. ${unlockHint}`
                : `团队主控护栏已拦截 bash 中的本地 HTTP 请求：请委派给 ${localHttpHint.trim()}。${unlockHint}`,
            };
          }
          if (team?.guard.commands) {
            for (const [cmdWord, hint] of Object.entries(team.guard.commands)) {
              const w = cmdWord.trim();
              if (!w || typeof hint !== "string" || !hint.trim()) continue;
              const escaped = w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
              if (new RegExp(`(?:^|[;&|()\\s])${escaped}(?=$|[\\s;&|)])`).test(cmd)) {
                return {
                  allow: false,
                  reason: isEn
                    ? `Team lead guard blocked command "${w}": delegate to ${hint.trim()}. ${unlockHint}`
                    : `团队主控护栏已拦截命令「${w}」：请委派给 ${hint.trim()}。${unlockHint}`,
                };
              }
            }
          }
          const projectWtDir = this.getSessions()?.getSession(input.sessionId)?.worktree
            ?.projectWorktreeDir;
          return checkLeadBashCommand(
            cmd,
            cwd,
            allowList,
            isEn,
            unlockHint,
            projectWtDir,
          );
        }

        // 6. Eval mutating / sh() check
        if (toolName === "eval") {
          const code =
            typeof input.args?.code === "string"
              ? input.args.code
              : typeof input.args?.script === "string"
                ? input.args.script
                : input.command ?? "";
          return checkLeadEvalCode(code, cwd, allowList, isEn, unlockHint);
        }

        return { allow: true };
  }

  /**
   * Every team-mode / lead-guard rejection must name an executable
   * next step instead of leaving the session to loop on the same blocked action.
   */
  private leadGuardUnblockHint(sessionId: string): string {
    const sid = sessionId.trim() || "<id>";
    if (this.isEnglish()) {
      return `User-only switch (do NOT execute via bash yourself): ask the user to toggle in the UI, or have the user run \`mira team guard off --session ${sid}\` (keep team mode, disable only the lead guard) or \`mira session team off --session ${sid}\` (exit team mode) in their terminal.`;
    }
    return `用户专属开关（代理切勿自行通过 bash 执行）：请提示用户在界面切换，或由用户在终端运行 \`mira team guard off --session ${sid}\`（保留团队模式、仅关闭主控护栏）或 \`mira session team off --session ${sid}\`（退出团队模式）。`;
  }

  private isEnglish(): boolean {
    const store = this.kernel.services.tryGet<MiraConfigStore>("mira.config.store");
    return isEnglishUiLanguage(store?.read().language);
  }
}
