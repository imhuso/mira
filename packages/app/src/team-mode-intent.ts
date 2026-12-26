export const TEAM_MODE_UPDATED_TOPIC = "team.mode.updated";
export const TEAM_APPROVAL_ROUTED_TOPIC = "team.approval.routed";

/**
 * Tools hidden from the lead's tool surface while team mode is on:
 * direct workspace writers plus `eval` (arbitrary code that can write files).
 * `bash` stays visible for read-only commands; mutating commands are blocked by
 * the `core.team-lead-guard` hook as the last line of defense. `write` stays
 * visible but is narrowed to virtual URLs (`agent://`, `proc://`) so the lead can
 * still message and stop its teammates; see {@link LEAD_VIRTUAL_URL_ONLY_TOOLS}.
 */
export const LEAD_TEAM_MODE_WRITE_TOOLS: ReadonlySet<string> = new Set([
  "edit",
  "ast_edit",
  "multi_edit",
  "apply_patch",
  "eval",
]);

/** Lead tools kept in team mode but restricted to virtual URL targets. */
export const LEAD_VIRTUAL_URL_ONLY_TOOLS: ReadonlySet<string> = new Set(["write"]);

export type TeamModeValue = "off" | "on";
export type TeamTierValue = "light" | "full";
export type TeamModeSource =
  | "default"
  | "project"
  | "launch"
  | "user_intent"
  | "user"
  | "lead"
  | "auto";

export interface TeamModeState {
  readonly sessionId: string;
  readonly mode: TeamModeValue;
  readonly tier: TeamTierValue;
  readonly guardEnabled: boolean;
  readonly manualOverride: boolean;
  readonly userLocked: boolean;
  readonly source: TeamModeSource;
  readonly configErrors: readonly string[];
  readonly escalationReason?: string;
  readonly updatedAt: number;
}

export interface TeamModeIntentResult {
  /** True only for an explicit, affirmative imperative ("用团队模式做…", "use team mode"); opens and locks team mode. */
  readonly matched: boolean;
  /**
   * `high`: explicit imperative (matched). `low`: team mode is mentioned but the intent is
   * unclear (discussion / question) — do not open or lock, only surface a one-click hint.
   * `none`: no intent, or explicitly negated.
   */
  readonly confidence: "high" | "low" | "none";
  /** True when the user explicitly negated team mode ("不用团队模式", "don't use team mode"). */
  readonly negated?: boolean;
  readonly trigger?: string;
}

/**
 * Negation word followed (within 0–4 chars / a short English phrase) by "团队" / "team".
 * Reduplicated A-not-A questions ("要不要" / "需不需要" / "用不用") are deliberation, not negation.
 */
const TEAM_INTENT_NEGATION_RE =
  /(?:(?<!要)不要|(?<!用)不用|(?<!需)不需要|无需|不必|不想|先不|别|没有|没|关闭|关掉|退出|取消|停用|禁用)[^，。！？,.!?;；\n]{0,4}团队|\b(?:don'?t|do\s+not|doesn'?t|does\s+not|no|not|without|never|disable|turn\s+off|stop|skip|avoid)\b[^.,!?;\n]{0,24}?\bteam\b/i;

/** Question / deliberation markers: such sentences never open team mode (unclear → hint only). */
const TEAM_INTENT_QUESTION_RE =
  /[?？]|吗|是否|要不要|需不需要|该不该|能不能|可不可以|^\s*(?:should|would|could|can|does|do|is|are|shall|what|why|how)\b|\bwhether\b/i;

const TEAM_INTENT_IMPERATIVE_PATTERNS: readonly { readonly re: RegExp; readonly label: string }[] = [
  { re: /(?:用|使用|开|开启|启用|打开|走|切到|切换到|进入)\s*团队(?:模式|协作)/, label: "用团队模式" },
  { re: /团队模式\s*(?:来)?\s*(?:做|处理|完成|执行|实现|修|跑|搞|推进)/, label: "团队模式做" },
  { re: /(?:用|使用|让|交给|派)\s*团队\s*来/, label: "让团队来" },
  { re: /交给团队|派团队/, label: "交给团队" },
  {
    re: /\b(?:use|enable|start|turn\s+on|switch\s+to|activate)\s+(?:the\s+)?team\s*mode\b/i,
    label: "use team mode",
  },
];

const TEAM_INTENT_MENTION_RE = /团队模式|团队协作|\bteam\s*mode\b/i;

/**
 * Deterministic detector for user intent to enter team mode on the first user message.
 * Only explicit affirmative imperatives are `high`; negated sentences are
 * `none`; questions and plain mentions are `low` (hint only, never auto-open).
 */
export function detectTeamModeIntent(text: string): TeamModeIntentResult {
  const trimmed = text.trim();
  if (!trimmed) {
    return { matched: false, confidence: "none" };
  }
  let suspected = false;
  for (const raw of trimmed.split(/(?<=[。！？!?；;\n])/)) {
    const sentence = raw.trim();
    if (!sentence) continue;
    const imperative = TEAM_INTENT_IMPERATIVE_PATTERNS.find((pat) => pat.re.test(sentence));
    if (!imperative && !TEAM_INTENT_MENTION_RE.test(sentence)) continue;
    if (TEAM_INTENT_NEGATION_RE.test(sentence)) {
      return { matched: false, confidence: "none", negated: true };
    }
    if (imperative && !TEAM_INTENT_QUESTION_RE.test(sentence)) {
      return { matched: true, confidence: "high", trigger: imperative.label };
    }
    suspected = true;
  }
  return suspected
    ? { matched: false, confidence: "low" }
    : { matched: false, confidence: "none" };
}
