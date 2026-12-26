/**
 * Classifies model/provider turn errors into transient rate limits (with optional
 * reset-window wait hints), transient upstream/network failures (5xx, timeouts,
 * connection resets), hard quota exhaustion, or other errors.
 */

export type ModelErrorClassification =
  | { readonly kind: "quota-exhausted"; readonly resetAfterMs?: number }
  | { readonly kind: "auth-or-region"; readonly requiresRelogin?: boolean }
  | { readonly kind: "rate-limit"; readonly resetAfterMs?: number }
  | { readonly kind: "transient"; readonly resetAfterMs?: number }
  | { readonly kind: "other" };

export type ModelFailureScopeHint = "provider" | "model";

const PER_MINUTE_RATE_LIMIT_RE =
  /\b(?:per[- ]?(?:minute|second)|rpm|tpm|requests?\s+per\s+(?:minute|second)|tokens?\s+per\s+(?:minute|second))\b/i;

const QUOTA_EXHAUSTED_RE =
  /(?:\b(?:insufficient_quota|insufficient[_\s-]*balance|no\s+available\s+accounts?|all\s+accounts?\s+(?:are\s+)?(?:exhausted|unavailable|depleted|rate[- ]?limited)|quota[_\s-]*exceeded|quota[_\s-]*exhausted|exceeded\s+your\s+current\s+quota|credit\s+balance|billing[_\s-]*(?:hard[_\s-]*)?limit|monthly\s+quota|weekly\s+quota|daily\s+quota|account\s+quota|out\s+of\s+credits|allowance\s+in\s+third[- ]party\s+apps|(?:monthly|weekly|daily|5[- ]?hours?|5h)\s+[^.\n]{0,80}?\b(?:allowance|usage\s+limit|spend(?:ing)?\s+limit|quota|limit)|reached\s+your\s+[^.\n]{0,80}?\b(?:allowance|usage\s+limit|quota|limit)|allowance\b[^.\n]{0,80}?\b(?:exhausted|exceeded|used\s+up|depleted)|exhausted\s+your\s+capacity(?:\s+on\s+this\s+model)?|resource[_\s-]*exhausted)\b|(?:月度|每月|每周|每日|今日)[^。\n]{0,40}?(?:额度|配额)[^。\n]{0,40}?(?:已用尽|已耗尽|用完|超限))/i;

const RELOGIN_REQUIRED_RE =
  /\b(?:oauth\s+refresh\s+failed(?:\s+for\s+[\w.-]+)?|oauth\s+refresh\s+returned\s+a\s+token\s+that\s+expires\s+too\s+soon|oauth\s+auth\s+derivation\s+failed|(?:google\s+)?token\s+refresh\s+failed|sign[- ]?in\s+is\s+no\s+longer\s+valid|sign\s+in\s+again|re-authenticate|invalid_grant|unauthorized_client|credential\s+store\s+(?:modify|read)\s+failed(?:\s+for\s+[\w.-]+)?|api\s+key\s+auth\s+failed\s+for\s+provider|oauth[_\s-]*(?:token|credentials?)\s*(?:expired|invalid|revoked))\b/i;

const AUTH_OR_REGION_RE =
  /(?:^\s*(?:401|403)\b|\b(?:http(?:\/\d(?:\.\d)?)?|status(?:\s+code)?|error|code)[\s:=]+(?:401|403)\b|\b(?:invalid[_\s-]*api[_\s-]*key|incorrect\s+api\s+key|api[_\s-]*key\s+(?:expired|invalid|not\s+valid)|authentication[_\s-]*(?:error|failed)|unauthorized|forbidden|permission[_\s-]*denied|(?:user\s+)?(?:location|region|country)\s+is\s+not\s+supported|not\s+available\s+in\s+your\s+(?:region|country)|geo[- ]?(?:blocked|restricted)|account\s+(?:suspended|disabled|deactivated))\b)/i;

const PROVIDER_SCOPE_QUOTA_RE =
  /(?:\b(?:billing|credit\s+balance|out\s+of\s+credits|account\s+quota|account\s+limit|organization|monthly|subscription|plan\s+and\s+billing|allowance\s+in\s+third[- ]party\s+apps|third[- ]party\s+app\s+allowance)\b|(?:月度|每月))/i;

const MODEL_SCOPE_QUOTA_RE =
  /\b(?:on\s+this\s+model|for\s+(?:this\s+)?model|model\s+(?:quota|limit|capacity)|capacity\s+on\s+this\s+model|5[- ]?hours?|5h)\b/i;

const MONTHLY_QUOTA_RE = /(?:\bmonthly\b|月度|每月)/i;
const WEEKLY_QUOTA_RE = /(?:\bweekly\b|每周)/i;
const DAILY_QUOTA_RE = /(?:\bdaily\b|每日|今日)/i;
const FIVE_HOUR_QUOTA_RE = /\b(?:5[- ]?hours?|5h)\b/i;
/** Cooldown for a hard quota whose reset window is not stated. */
const UNKNOWN_QUOTA_COOLDOWN_MS = 3_600_000;
/** Longest cooldown for a quota whose reset time is only guessed; afterwards one request may probe it. */
export const MAX_HEURISTIC_QUOTA_COOLDOWN_MS = 6 * 3_600_000;
/** Max duration accepted when parsing an explicit reset window (90 days). */
const MAX_EXPLICIT_RESET_MS = 90 * 86_400_000;
/** Rate-limit reset hints longer than this are treated as long quota exhaustion rather than short retry. */
export const LONG_RESET_THRESHOLD_MS = 300_000;

/**
 * Parses an explicit future reset timestamp (epoch ms) from an error message:
 * - Relative durations: "resets in 4h 30m", "try again in 2d", "available again in 45 minutes", "retry-after: 3600"
 * - ISO timestamps: "resets at 2026-12-12T18:00:00Z", "until 2026-12-12 18:00 UTC"
 * - HTTP-date / RFC 2822: "Retry-After: Sat, 12 Dec 2026 18:00:00 GMT"
 * - Time-of-day with UTC/GMT: "resets at 18:00 UTC", "at 6:30 PM UTC"
 */
export function parseErrorResetAt(errorText: string, now: number = Date.now()): number | undefined {
  if (!errorText) return undefined;

  // 1. Relative duration (uncapped up to 90 days)
  const rawDelay = parseRawResetDelayMs(errorText);
  if (rawDelay !== undefined && rawDelay > 0) {
    return now + Math.min(MAX_EXPLICIT_RESET_MS, rawDelay);
  }

  // 2. ISO-8601 timestamp (e.g. 2026-12-12T18:00:00Z or 2026-12-12 18:00:00 UTC or +08:00)
  const isoMatch =
    /\b(\d{4}-\d{2}-\d{2})[T\s](\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?)(Z|[+-]\d{2}:?\d{2}|\s*UTC|\s*GMT)\b/i.exec(
      errorText,
    );
  if (isoMatch) {
    const tz = isoMatch[3]!.trim().toUpperCase();
    const normalizedTz = tz === "UTC" || tz === "GMT" ? "Z" : tz;
    const parsed = Date.parse(`${isoMatch[1]}T${isoMatch[2]}${normalizedTz}`);
    if (Number.isFinite(parsed) && parsed > now && parsed - now <= MAX_EXPLICIT_RESET_MS) {
      return parsed;
    }
  }

  // 3. RFC 2822 / HTTP-date (e.g. "Sat, 12 Dec 2026 18:00:00 GMT")
  const httpDateMatch =
    /\b(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun),\s+\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{4}\s+\d{2}:\d{2}:\d{2}\s+(?:GMT|UTC)\b/i.exec(
      errorText,
    );
  if (httpDateMatch) {
    const parsed = Date.parse(httpDateMatch[0]);
    if (Number.isFinite(parsed) && parsed > now && parsed - now <= MAX_EXPLICIT_RESET_MS) {
      return parsed;
    }
  }

  // 4. Time-of-day in UTC/GMT (e.g. "resets at 18:00 UTC" or "at 6:30 PM UTC")
  const todMatch =
    /(?:reset(?:s)?|available|try\s+again|resume(?:s)?)\s+(?:at|after)\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?\s*(UTC|GMT)\b/i.exec(
      errorText,
    );
  if (todMatch) {
    let hour = Number.parseInt(todMatch[1]!, 10);
    const minute = Number.parseInt(todMatch[2]!, 10);
    const second = todMatch[3] ? Number.parseInt(todMatch[3], 10) : 0;
    const ampm = todMatch[4]?.toUpperCase();
    if (ampm === "PM" && hour < 12) hour += 12;
    if (ampm === "AM" && hour === 12) hour = 0;
    if (hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59 && second >= 0 && second <= 59) {
      const d = new Date(now);
      let candidate = Date.UTC(
        d.getUTCFullYear(),
        d.getUTCMonth(),
        d.getUTCDate(),
        hour,
        minute,
        second,
      );
      if (candidate <= now) {
        candidate += 86_400_000;
      }
      return candidate;
    }
  }

  return undefined;
}

/**
 * Until when (epoch ms) a provider/model with an exhausted hard quota should be skipped:
 * 1. Explicit reset duration or timestamp parsed from the error text
 * 2. Optional `usageResetAt` from `model.usage` exhausted window
 * 3. Period keyword fallback: monthly/weekly/daily → 6h (monthly never past the first day
 *    of next month UTC), 5h → +5h, otherwise one hour.
 */
export function quotaExhaustedUntil(
  errorText: string,
  now: number = Date.now(),
  usageResetAt?: number,
): number {
  const parsedResetAt = parseErrorResetAt(errorText, now);
  if (parsedResetAt !== undefined) return parsedResetAt;
  if (typeof usageResetAt === "number" && Number.isFinite(usageResetAt) && usageResetAt > now) {
    return usageResetAt;
  }
  if (MONTHLY_QUOTA_RE.test(errorText)) {
    const d = new Date(now);
    return Math.min(
      Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1),
      now + MAX_HEURISTIC_QUOTA_COOLDOWN_MS,
    );
  }
  if (WEEKLY_QUOTA_RE.test(errorText) || DAILY_QUOTA_RE.test(errorText)) {
    return now + MAX_HEURISTIC_QUOTA_COOLDOWN_MS;
  }
  if (FIVE_HOUR_QUOTA_RE.test(errorText)) return now + 5 * 3_600_000;
  return now + UNKNOWN_QUOTA_COOLDOWN_MS;
}

/**
 * Infers whether a failure should cool down the specific `provider/model` or the entire `provider`.
 */
export function inferFailureScope(
  errorText: string,
  kind: ModelErrorClassification["kind"],
  modelId: string | undefined,
): ModelFailureScopeHint {
  if (!modelId) return "provider";
  if (kind === "auth-or-region") return "provider";
  if (kind === "rate-limit" || kind === "transient") return "model";
  if (kind === "quota-exhausted") {
    // Gateway-routed ids (`group/x`, `devin/x`) carry their own upstream account; an
    // exhausted upstream quota says nothing about the gateway's other routes.
    if (modelId.includes("/")) return "model";
    if (PROVIDER_SCOPE_QUOTA_RE.test(errorText)) return "provider";
    if (MODEL_SCOPE_QUOTA_RE.test(errorText)) return "model";
    // Long-reset 429 / RESOURCE_EXHAUSTED without account-level wording is commonly per-model/pool.
    const rawDelay = parseRawResetDelayMs(errorText);
    if (rawDelay !== undefined && rawDelay > LONG_RESET_THRESHOLD_MS) {
      return "model";
    }
    return "provider";
  }
  return "provider";
}

const RATE_LIMIT_RE =
  /\b(?:429|503|529|rate[_\s-]*limit(?:ed|s)?|too\s+many\s+requests|overloaded(?:_error)?|temporarily\s+unavailable|service\s+unavailable|high\s+demand|at\s+capacity|server[_\s]busy|requests?\s+per\s+(?:minute|second)|tokens?\s+per\s+(?:minute|second)|per[- ]?(?:minute|second)|reset(?:s)?\s+in\s+\d+|try\s+again\s+in\s+\d+|(?:please\s+)?retry\s+in\s+\d+|retry[_\s-]*after)\b/i;

/**
 * Transient upstream 5xx, timeout, and network/stream disconnect errors that
 * should be retried with backoff rather than failing immediately.
 */
const TRANSIENT_ERROR_RE =
  /(?:^\s*(?:500|502|504|520|521|522|523|524)\b(?!\s*(?:ms|s|m|h|d|kb|mb|gb|tokens?|chars?|bytes?|lines?)\b)|\b(?:http(?:\/\d(?:\.\d)?)?|status(?:\s+code)?|error|code|upstream|gateway|server|returned|response)[\s:=]+(?:500|502|504|520|521|522|523|524)\b|\b(?:500|502|504|520|521|522|523|524)\s*(?:[:\-–]|internal\s+server\s+error|bad\s+gateway|gateway\s+time[- ]?out|upstream|server\s+error|error)\b|\b(?:internal\s+server\s+error|bad\s+gateway|gateway\s+time[- ]?out|upstream\s+(?:request\s+)?(?:failed|error|time[- ]?out|unavailable|connect\s+error|disconnect(?:ed)?|closed|reset)|no\s+(?:healthy|available)\s+upstream|all\s+(?:upstreams?|candidates?|routes?)\s+failed|upstream\s+server\s+error|timed?\s*out|timeout|etimedout|econnreset|econnrefused|epipe|ehostunreach|enetunreach|eai_again|und_err_connect_timeout|und_err_headers_timeout|und_err_body_timeout|und_err_socket|fetch\s+failed|socket\s+hang\s+up|network\s+error|connection\s+(?:reset|closed|refused|terminated|aborted|timed?\s*out)|premature\s+close|stream\s+(?:closed|aborted|reset|ended)\s+(?:unexpectedly|prematurely)|other\s+side\s+closed)\b)/i;

/**
 * Permanent client/auth/policy/configuration errors that should never be
 * retried blindly (even for `group/*` routing groups).
 */
const PERMANENT_MODEL_ERROR_RE =
  /(?:^\s*(?:400|401|403|404|422)\b|\b(?:http(?:\/\d(?:\.\d)?)?|status(?:\s+code)?|error|code)[\s:=]+(?:400|401|403|404|422)\b|\b(?:invalid[_\s-]*api[_\s-]*key|authentication[_\s-]*(?:error|failed)|unauthorized|forbidden|permission[_\s-]*denied|(?:user\s+)?(?:location|region|country)\s+is\s+not\s+supported|not\s+available\s+in\s+your\s+(?:region|country)|model[_\s-]*not[_\s-]*found|invalid[_\s-]*request|bad[_\s-]*request|invalid[_\s-]*argument|unsupported\s+parameter|context[_\s-]*(?:length|window)[_\s-]*exceeded|maximum\s+context\s+length|prompt\s+is\s+too\s+long|content[_\s-]*(?:filter|policy|moderation)|safety[_\s-]*filter)\b)/i;

const MIN_RETRY_DELAY_MS = 1_000;
const MAX_RETRY_DELAY_MS = 300_000;

/** Core-level transient-error retry budget for direct models (on top of the runtime's own short retries). */
export const TRANSIENT_RETRY_MAX_ATTEMPTS = 5;
/** Bounded Core-level transient/rate-limit retry budget for `group/*` gateway routing groups. */
export const GROUP_TRANSIENT_RETRY_MAX_ATTEMPTS = 2;
/** Bounded retry budget for opaque non-permanent errors on `group/*` routing groups. */
export const GROUP_OTHER_RETRY_MAX_ATTEMPTS = 2;
const BACKOFF_BASE_MS = 10_000;
const BACKOFF_CAP_MS = 160_000;

/**
 * Webhook-style exponential backoff with ±20% jitter: ~10s, 20s, 40s, 80s, 160s.
 * Jitter spreads concurrent sessions (e.g. parallel subagents) so they do not hit
 * an overloaded provider in lockstep.
 */
export function computeRetryBackoffMs(attempt: number, random: () => number = Math.random): number {
  const exp = Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, attempt - 1));
  const jitter = 1 + (random() * 2 - 1) * 0.2;
  return Math.round(exp * jitter);
}

const DURATION_TRIGGER_RE =
  /(?:reset(?:s)?\s+(?:in|after)|available\s+(?:again\s+)?in|try\s+again\s+in|(?:please\s+)?retry\s+in|retry[- ]?after:?\s*|please\s+wait|wait)\s+/i;

function unitToMs(unit: string): number | undefined {
  switch (unit.toLowerCase()) {
    case "ms":
    case "millisecond":
    case "milliseconds":
      return 1;
    case "s":
    case "sec":
    case "secs":
    case "second":
    case "seconds":
      return 1_000;
    case "m":
    case "min":
    case "mins":
    case "minute":
    case "minutes":
      return 60_000;
    case "h":
    case "hr":
    case "hrs":
    case "hour":
    case "hours":
      return 3_600_000;
    case "d":
    case "day":
    case "days":
      return 86_400_000;
    default:
      return undefined;
  }
}

/**
 * Extracts an uncapped wait duration (in ms, bounded by [1s, 90d]) from common
 * provider rate-limit / quota reset messages.
 */
export function parseRawResetDelayMs(errorText: string): number | undefined {
  if (!errorText) return undefined;

  const triggerMatch = DURATION_TRIGGER_RE.exec(errorText);
  if (!triggerMatch) return undefined;

  const rest = errorText.slice(triggerMatch.index + triggerMatch[0].length);

  // Match one or more consecutive `<number><optional-space><optional-unit>` components (e.g. `1h30m`, `2m 15s`, `20s`, `20`)
  const firstMatch = /^(\d+(?:\.\d+)?)(?:\s*([a-zA-Z]+))?/.exec(rest);
  if (!firstMatch) return undefined;

  const firstNum = Number.parseFloat(firstMatch[1]!);
  if (!Number.isFinite(firstNum) || firstNum <= 0) return undefined;

  let totalMs = 0;
  let cursor = firstMatch[0].length;
  if (firstMatch[2]) {
    const mult = unitToMs(firstMatch[2]);
    if (mult === undefined) {
      // Unrecognized unit attached to duration (e.g. "10 apples") -> do not guess seconds
      return undefined;
    }
    totalMs += firstNum * mult;
  } else {
    // Bare number (e.g. "retry-after: 20") defaults to seconds
    totalMs += firstNum * 1_000;
    return Math.min(MAX_EXPLICIT_RESET_MS, Math.max(MIN_RETRY_DELAY_MS, Math.ceil(totalMs)));
  }

  // Parse additional compound segments like `30m` / `15s` in `1h30m15s` or `1h 30m`
  while (cursor < rest.length) {
    const nextSeg = /^\s*(\d+(?:\.\d+)?)\s*([a-zA-Z]+)/.exec(rest.slice(cursor));
    if (!nextSeg) break;
    const segNum = Number.parseFloat(nextSeg[1]!);
    const segMult = unitToMs(nextSeg[2]!);
    if (!Number.isFinite(segNum) || segNum < 0 || segMult === undefined) {
      break;
    }
    totalMs += segNum * segMult;
    cursor += nextSeg[0].length;
  }

  if (totalMs <= 0) return undefined;
  return Math.min(MAX_EXPLICIT_RESET_MS, Math.max(MIN_RETRY_DELAY_MS, Math.ceil(totalMs)));
}

/**
 * Extracts a short retry wait duration (in ms, capped at `MAX_RETRY_DELAY_MS`) from
 * common provider rate-limit messages.
 */
export function parseRateLimitResetMs(errorText: string): number | undefined {
  const raw = parseRawResetDelayMs(errorText);
  if (raw === undefined) return undefined;
  return Math.min(MAX_RETRY_DELAY_MS, raw);
}

/**
 * Parses a human-friendly duration string like `30m`, `2h`, `1h30m`, `1d`, `45s` into ms.
 */
export function parseDurationStringMs(input: string): number | undefined {
  const trimmed = input.trim();
  if (!trimmed) return undefined;
  let cursor = 0;
  let totalMs = 0;
  let matchedAny = false;
  while (cursor < trimmed.length) {
    const seg = /^\s*(\d+(?:\.\d+)?)\s*([a-zA-Z]+)/.exec(trimmed.slice(cursor));
    if (!seg) return undefined;
    const num = Number.parseFloat(seg[1]!);
    const mult = unitToMs(seg[2]!);
    if (!Number.isFinite(num) || num <= 0 || mult === undefined) return undefined;
    totalMs += num * mult;
    cursor += seg[0].length;
    matchedAny = true;
  }
  if (!matchedAny || totalMs <= 0) return undefined;
  return Math.min(MAX_EXPLICIT_RESET_MS, Math.ceil(totalMs));
}

export function classifyModelError(
  errorText: string,
  now: number = Date.now(),
): ModelErrorClassification {
  if (!errorText) return { kind: "other" };
  // Per-minute / per-second limits (even if worded "quota metric ... per minute") are transient rate limits.
  if (PER_MINUTE_RATE_LIMIT_RE.test(errorText)) {
    const resetAfterMs = parseRateLimitResetMs(errorText);
    return {
      kind: "rate-limit",
      ...(resetAfterMs !== undefined ? { resetAfterMs } : {}),
    };
  }
  if (QUOTA_EXHAUSTED_RE.test(errorText)) {
    const resetAt = parseErrorResetAt(errorText, now);
    const resetAfterMs = resetAt !== undefined ? Math.max(MIN_RETRY_DELAY_MS, resetAt - now) : undefined;
    return {
      kind: "quota-exhausted",
      ...(resetAfterMs !== undefined ? { resetAfterMs } : {}),
    };
  }
  if (RELOGIN_REQUIRED_RE.test(errorText)) {
    return { kind: "auth-or-region", requiresRelogin: true };
  }
  if (AUTH_OR_REGION_RE.test(errorText)) {
    return { kind: "auth-or-region" };
  }
  if (RATE_LIMIT_RE.test(errorText)) {
    const resetAt = parseErrorResetAt(errorText, now);
    if (resetAt !== undefined && resetAt - now > LONG_RESET_THRESHOLD_MS) {
      return { kind: "quota-exhausted", resetAfterMs: resetAt - now };
    }
    const resetAfterMs = parseRateLimitResetMs(errorText);
    return {
      kind: "rate-limit",
      ...(resetAfterMs !== undefined ? { resetAfterMs } : {}),
    };
  }
  if (TRANSIENT_ERROR_RE.test(errorText)) {
    const resetAfterMs = parseRateLimitResetMs(errorText);
    return {
      kind: "transient",
      ...(resetAfterMs !== undefined ? { resetAfterMs } : {}),
    };
  }
  return { kind: "other" };
}

export function isCredentialReloginError(errorText: string): boolean {
  if (!errorText) return false;
  return RELOGIN_REQUIRED_RE.test(errorText);
}

/** Codes Core raises when a request was held back by outbound privacy. */
const PRIVACY_HOLD_CODE_RE = /\bPRIVACY_(?:BLOCKED|NO_DETECTOR|DETECT_FAILED)\b/;

/**
 * Outbound privacy holds are decisions, not provider failures: retrying only repeats them.
 * Runtimes may surface either the human message or the bare `PRIVACY_*` code.
 */
export function isPrivacyHoldMessage(errorText: string): boolean {
  if (!errorText) return false;
  return errorText.startsWith("Request held back:") || PRIVACY_HOLD_CODE_RE.test(errorText);
}

export function isPermanentModelError(errorText: string): boolean {
  if (!errorText) return false;
  if (isPrivacyHoldMessage(errorText)) return true;
  return (
    PERMANENT_MODEL_ERROR_RE.test(errorText) ||
    AUTH_OR_REGION_RE.test(errorText) ||
    RELOGIN_REQUIRED_RE.test(errorText)
  );
}

export function isGroupModelRef(model?: { readonly id?: string }): boolean {
  return typeof model?.id === "string" && model.id.startsWith("group/");
}
