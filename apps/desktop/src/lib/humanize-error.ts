import type { RuntimeProviderAuthFailureReason } from "@mira/runtime-api";
import type { TFunction } from "i18next";
import { i18n } from "../i18n/index.ts";
import { readProviderAuthRecovery } from "./provider-auth-recovery.ts";

/**
 * Shared error humanization: every UI surface
 * (ErrorCard, toasts, automation run history, settings validation, notifications…)
 * must turn raw runtime / provider / RPC errors into a localized, user-readable sentence.
 * Raw text (JSON bodies, HTTP status codes, stack traces) never reaches the headline;
 * callers may only show it inside a collapsed "details" disclosure.
 */
export type ErrorCategory =
  | "privacyBlocked"
  | "quota"
  | "rateLimit"
  | "contextTooLong"
  | "auth"
  | "modelUnavailable"
  | "server"
  | "timeout"
  | "disconnected"
  | "network"
  | "leadModelNotAllowed"
  | "noLeadCandidate"
  | "autopilotNotRunning"
  | "autopilotSwitchFailed"
  | "autopilotUnknownDriver"
  | "sourceUnavailable"
  | "storagePlanExpired"
  | "storageRunActive"
  | "storageRunNotWaiting"
  | "worktreeInUse"
  | "browserProfilesBusy"
  | "browserProfileInUse"
  | "localOnly"
  | "providerAuthNotInstalled"
  | "providerAuthOutdated"
  | "providerAuthTimeout"
  | "providerAuthFailed"
  | "runtimeDownloadFailed"
  | "runtimeIntegrityMismatch"
  | "runtimeUnsupportedPlatform"
  | "addToTurnUnsupported"
  | "addToTurnAttachmentsUnsupported"
  | PluginErrorCategory
  | "unknown";

type PluginErrorCategory =
  | "pluginSourceNotFound"
  | "pluginSourceInvalid"
  | "pluginEntryNotFound"
  | "pluginAlreadyInstalled"
  | "pluginNotInstalled"
  | "pluginIdInvalid"
  | "pluginLoadFailed"
  | "pluginGitFailed"
  | "pluginGitMissing";

export interface ErrorClassification {
  readonly category: ErrorCategory;
  /** Minutes until a rate limit / quota resets, when the provider says so. */
  readonly resetMinutes?: number;
  /** Cleaned provider message, only present when it is safe to show to end users. */
  readonly reason?: string;
  /** Original text, for collapsed details / logs only. */
  readonly raw: string;
}

export interface HumanizedError extends ErrorClassification {
  /** Localized one-sentence headline (never contains JSON / status codes / stacks). */
  readonly title: string;
  /** Optional localized follow-up suggestion or readable provider reason. */
  readonly hint?: string;
  /** Whether switching to another model is the natural recovery action. */
  readonly suggestSwitchModel: boolean;
}

/** Extracts the raw text of any thrown value (for details / logs, never for headlines). */
export function errorRawText(input: unknown): string {
  if (input === null || input === undefined) return "";
  if (typeof input === "string") return input;
  if (input instanceof Error) return input.message || input.name;
  if (typeof input === "object") {
    const rec = input as Record<string, unknown>;
    if (typeof rec.message === "string") return rec.message;
    try {
      return JSON.stringify(input);
    } catch {
      return String(input);
    }
  }
  return String(input);
}

const STATUS_CODE_RES: readonly RegExp[] = [
  /^\s*(?:HTTP\s*)?([1-5]\d{2})\b(?=\s*[:\-–{(]|\s+[A-Za-z{])/i,
  /\b(?:status(?:\s*code)?|HTTP)\s*[:=]?\s*([1-5]\d{2})\b/i,
  /"(?:status|statusCode|status_code)"\s*:\s*([1-5]\d{2})\b/,
];

function extractStatusCode(text: string): number | undefined {
  for (const re of STATUS_CODE_RES) {
    const m = re.exec(text);
    if (m) return Number(m[1]);
  }
  return undefined;
}

const MESSAGE_KEYS = ["message", "error_description", "detail", "error", "msg"] as const;

function pickJsonMessage(value: unknown, depth = 0): string | undefined {
  if (depth > 3 || value === null || typeof value !== "object") return undefined;
  const rec = value as Record<string, unknown>;
  for (const key of MESSAGE_KEYS) {
    const v = rec[key];
    if (typeof v === "string" && v.trim()) return v.trim();
    if (v && typeof v === "object") {
      const nested = pickJsonMessage(v, depth + 1);
      if (nested) return nested;
    }
  }
  return undefined;
}

/** Pulls a `message` out of a (possibly truncated) JSON error body embedded in raw text. */
export function extractErrorMessage(raw: string): string | undefined {
  const start = raw.indexOf("{");
  if (start === -1) return undefined;
  const end = raw.lastIndexOf("}");
  if (end > start) {
    try {
      const parsed: unknown = JSON.parse(raw.slice(start, end + 1));
      const picked = pickJsonMessage(parsed);
      if (picked) return picked;
    } catch {
      // Truncated / non-JSON body: fall back to a lenient regex below.
    }
  }
  const m = /"(?:message|error_description|detail|msg)"\s*:\s*"((?:[^"\\]|\\.)*)/.exec(
    raw.slice(start),
  );
  if (!m?.[1]) return undefined;
  return m[1].replace(/\\(["\\/])/g, "$1").replace(/\\n/g, " ").trim() || undefined;
}

const TECH_PREFIX_RES: readonly RegExp[] = [
  /^(?:Uncaught\s+)?(?:[A-Z][A-Za-z]*)?(?:Error|Exception)\s*:\s*/,
  /^(?:HTTP\s*)?[1-5]\d{2}\s*(?:[:\-–]\s*|\s+(?=[A-Za-z]))/i,
  /^status(?:\s*code)?\s*[:=]?\s*[1-5]\d{2}\s*:?\s*/i,
  /^\[[^\]]{1,40}\]\s*/,
];

/** Removes technical prefixes such as `Error:`, `RpcError:`, `429:` or `HTTP 500 -`. */
export function stripTechnicalPrefixes(text: string): string {
  let out = text.trim();
  for (let i = 0; i < 6; i++) {
    const before = out;
    for (const re of TECH_PREFIX_RES) out = out.replace(re, "").trim();
    if (out === before) break;
  }
  return out;
}

export interface ErrorDetail {
  /** HTTP-like status code when the provider text carries one (e.g. 503). */
  readonly code?: number;
  /** Plain provider message: JSON bodies unwrapped, technical prefixes stripped. */
  readonly message?: string;
}

const MAX_DETAIL_MESSAGE_LENGTH = 300;

/** Splits a raw provider error into a status code and a plain (non-JSON) message for display. */
export function extractErrorDetail(input: unknown): ErrorDetail {
  const raw = errorRawText(input).trim();
  if (!raw) return {};
  const code = extractStatusCode(raw);
  const unwrapped = extractErrorMessage(raw) ?? (raw.includes("{") ? undefined : raw);
  let message = unwrapped ? stripTechnicalPrefixes(unwrapped).replace(/\s+/g, " ").trim() : "";
  if (message.length > MAX_DETAIL_MESSAGE_LENGTH) {
    message = `${message.slice(0, MAX_DETAIL_MESSAGE_LENGTH)}…`;
  }
  return {
    ...(code !== undefined ? { code } : {}),
    ...(message ? { message } : {}),
  };
}

const UNSAFE_TEXT_RES: readonly RegExp[] = [
  /[{}[\]<>`]/,
  /\n/,
  /\bat\s+\S+\s*\(?[^\s)]*:\d+:\d+/,
  /\bE[A-Z]{4,}\b/,
  /\b(?:errno|stack|traceback|undefined|null|NaN|0x[0-9a-f]+)\b/i,
  /\b(?:[A-Z][a-z]+)?(?:Error|Exception)\b/,
  /^[1-5]\d{2}\b/,
  /::|=>|\w+\.\w+\(/,
  /\b[a-z]+(?:_[a-z]+){1,}\b/,
];

function toSafeReason(text: string | undefined): string | undefined {
  if (!text) return undefined;
  const cleaned = stripTechnicalPrefixes(text).replace(/\s+/g, " ").trim();
  if (cleaned.length < 2 || cleaned.length > 200) return undefined;
  if (UNSAFE_TEXT_RES.some((re) => re.test(cleaned))) return undefined;
  return cleaned.replace(/[.。]+$/u, "");
}

const DURATION_UNIT_MINUTES: ReadonlyArray<readonly [RegExp, number]> = [
  [/^(?:d|days?|天)$/i, 1440],
  [/^(?:h|hrs?|hours?|小时)$/i, 60],
  [/^(?:m|mins?|minutes?|分钟?)$/i, 1],
  [/^(?:s|secs?|seconds?|秒)$/i, 1 / 60],
];

function parseDurationMinutes(text: string): number | undefined {
  const re = /(\d+(?:\.\d+)?)\s*(days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s|天|小时|分钟|分|秒)(?![a-z])/gi;
  let total = 0;
  let found = false;
  let lastEnd = -1;
  for (const m of text.matchAll(re)) {
    const idx = m.index ?? 0;
    // Only accept a contiguous run of duration parts (`1h 5m`, `2 hours 10 minutes`).
    if (found && text.slice(lastEnd, idx).replace(/[\s,]|and/gi, "") !== "") break;
    const unit = DURATION_UNIT_MINUTES.find(([u]) => u.test(m[2]!));
    if (!unit) break;
    total += Number(m[1]) * unit[1];
    found = true;
    lastEnd = idx + m[0].length;
  }
  return found ? total : undefined;
}

/** Parses "reset in 32 minutes" / "try again in 1h5m" / "Retry-After: 120" / ISO reset timestamps. */
export function parseResetMinutes(text: string, now: number = Date.now()): number | undefined {
  const rel =
    /(?:resets?|try\s+again|retry|available(?:\s+again)?|refresh(?:es)?)\s+(?:in|after)\s+(?:about\s+|approximately\s+|~\s*)?([^.;)"]{1,48})/i.exec(
      text,
    ) ?? /约?\s*([\d.]+\s*(?:天|小时|分钟|分|秒)[\d.\s天小时分钟秒]*)后/u.exec(text);
  if (rel?.[1]) {
    const minutes = parseDurationMinutes(rel[1]);
    if (minutes !== undefined) return Math.max(0, Math.ceil(minutes));
  }
  const retryAfter = /retry[-_\s]?after["'\s:=]+(\d+)\b/i.exec(text);
  if (retryAfter?.[1]) return Math.max(0, Math.ceil(Number(retryAfter[1]) / 60));
  const abs =
    /(?:resets?\s+at|reset_at|resetAt|\bat)\s*["':=]*\s*(\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)/i.exec(
      text,
    );
  if (abs?.[1]) {
    const ts = Date.parse(abs[1]);
    if (Number.isFinite(ts) && ts > now) return Math.ceil((ts - now) / 60_000);
  }
  return undefined;
}

const RATE_LIMIT_RE =
  /rate[\s_-]*limit|too\s+many\s+requests|quota|allowance|usage[\s_-]*limit|limit\s+reached|insufficient[\s_-]*(?:quota|credits?|balance|funds)|resource[\s_-]*exhausted|out\s+of\s+credits?|billing|限流|额度|配额/i;
const QUOTA_RE =
  /quota|allowance|usage[\s_-]*limit|limit\s+reached|insufficient[\s_-]*(?:quota|credits?|balance|funds)|out\s+of\s+credits?|billing|exhausted|额度|配额/i;
const CONTEXT_RE =
  /context[\s_-]*(?:length|window|limit)|maximum\s+context|prompt\s+is\s+too\s+long|too\s+many\s+tokens|input\s+is\s+too\s+long|request\s+too\s+large|max(?:imum)?[\s_-]*tokens?\s+exceeded|上下文.*(?:超|过长)/i;
const AUTH_RE =
  /unauthori[sz]ed|invalid[\s_-]*(?:api[\s_-]*)?key|incorrect\s+api\s+key|api[\s_-]*key|authenticat|invalid[\s_-]*token|token\s+(?:has\s+)?expired|not\s+logged\s+in|login\s+required|oauth\s+refresh\s+failed|token\s+refresh\s+failed|sign[- ]in\s+is\s+no\s+longer\s+valid|invalid_grant|unauthorized_client|credential\s+store\s+(?:modify|read)\s+failed|鉴权|认证失败|未登录|重新登录|登录.*失效/i;
const MODEL_UNAVAILABLE_RE =
  /model[\s_-]*not[\s_-]*(?:found|available|supported)|no\s+such\s+model|unknown\s+model|unsupported\s+model|model\s+\S+\s+(?:is\s+)?(?:not\s+available|unavailable|not\s+supported|deprecated|does\s+not\s+exist)|模型不可用|模型不存在/i;
const SERVER_RE =
  /overloaded|internal\s+server\s+error|bad\s+gateway|service\s+unavailable|gateway\s+timeout|upstream|server\s+error|服务(?:器)?(?:异常|繁忙)/i;
const TIMEOUT_RE = /timed?\s*out|timeout|deadline\s+exceeded|超时/i;
const DISCONNECTED_RE =
  /not\s+connected\s+to\s+mira\s+core|failed\s+to\s+connect\s+to\s+mira\s+core|websocket\s+closed|connection\s+to\s+core|未连接到?\s*Mira/i;
const NETWORK_RE =
  /econnreset|econnrefused|enotfound|eai_again|enetunreach|ehostunreach|fetch\s+failed|failed\s+to\s+fetch|network|socket\s+hang\s+up|connection\s+(?:reset|refused|closed|error|lost)|dns|offline|网络/i;
const LEAD_NOT_ALLOWED_RE =
  /LEAD_MODEL_NOT_ALLOWED|session\.leadModelOverride|单次指定主控模型|主控模型.*(?:已被禁用|不在启用的主控候选列表)/i;
const NO_LEAD_CANDIDATE_RE = /NO_LEAD_CANDIDATE_AVAILABLE|没有可用的主控候选/i;
const PRIVACY_BLOCK_RE = /PRIVACY_(?:BLOCKED|NO_DETECTOR|DETECT_FAILED)|Request held back:/;
const SOURCE_UNAVAILABLE_RE = /This trigger source is not available on this system/;
const PROFILE_IN_USE_RE = /is currently in use; close its tabs/;
const LOCAL_ONLY_RE = /is restricted to local host callers/;

const BUSINESS_CODE_CATEGORIES: Readonly<Record<string, ErrorCategory>> = {
  AUTOPILOT_NOT_RUNNING: "autopilotNotRunning",
  AUTOPILOT_DRIVER_SWITCH_FAILED: "autopilotSwitchFailed",
  AUTOPILOT_UNKNOWN_DRIVER: "autopilotUnknownDriver",
  WORKTREE_IN_USE: "worktreeInUse",
  BROWSER_PROFILES_BUSY: "browserProfilesBusy",
  RUNTIME_DOWNLOAD_FAILED: "runtimeDownloadFailed",
  RUNTIME_INTEGRITY_MISMATCH: "runtimeIntegrityMismatch",
  RUNTIME_UNSUPPORTED_PLATFORM: "runtimeUnsupportedPlatform",
};

const PROVIDER_AUTH_CATEGORIES: Readonly<
  Record<RuntimeProviderAuthFailureReason, ErrorCategory>
> = {
  "not-installed": "providerAuthNotInstalled",
  outdated: "providerAuthOutdated",
  timeout: "providerAuthTimeout",
  failed: "providerAuthFailed",
};

const STORAGE_CODE_CATEGORIES: Readonly<Record<string, ErrorCategory>> = {
  STORAGE_PLAN_EXPIRED: "storagePlanExpired",
  STORAGE_RUN_ACTIVE: "storageRunActive",
  STORAGE_RUN_NOT_AWAITING: "storageRunNotWaiting",
};

const PLUGIN_CODE_CATEGORIES: Readonly<Record<string, PluginErrorCategory>> = {
  PLUGIN_SOURCE_NOT_FOUND: "pluginSourceNotFound",
  PLUGIN_SOURCE_INVALID: "pluginSourceInvalid",
  PLUGIN_ENTRY_NOT_FOUND: "pluginEntryNotFound",
  PLUGIN_ALREADY_INSTALLED: "pluginAlreadyInstalled",
  PLUGIN_NOT_INSTALLED: "pluginNotInstalled",
  PLUGIN_ID_INVALID: "pluginIdInvalid",
  PLUGIN_LOAD_FAILED: "pluginLoadFailed",
  PLUGIN_GIT_FAILED: "pluginGitFailed",
};
const GIT_MISSING_RE = /spawn git ENOENT/;
const GIT_FAILED_RE = /^git \w+ failed:/;

/** Plugin install errors carry their own code; their raw text must not hit the generic rules. */
function pluginCategory(code: string, raw: string): PluginErrorCategory | undefined {
  if (GIT_MISSING_RE.test(raw)) return "pluginGitMissing";
  return PLUGIN_CODE_CATEGORIES[code] ?? (GIT_FAILED_RE.test(raw) ? "pluginGitFailed" : undefined);
}

/** Pure classification of a raw error string (no i18n). */
export function classifyError(input: unknown, now: number = Date.now()): ErrorClassification {
  const raw = errorRawText(input).trim();
  const extracted = extractErrorMessage(raw);
  const status = extractStatusCode(raw);
  const haystack = raw;
  const codeText =
    input && typeof input === "object" && typeof (input as { code?: unknown }).code === "string"
      ? (input as { code: string }).code
      : "";

  // RpcError carries the numeric JSON-RPC code; the business code sits in `data.code`.
  const dataObj = (input as { data?: { code?: unknown; capability?: unknown } } | null | undefined)?.data;
  const dataCode = dataObj?.code;
  const businessCode = codeText || String(dataCode ?? "");
  const authRecovery = readProviderAuthRecovery(input);
  const capabilityCategory: ErrorCategory | undefined =
    businessCode === "CAPABILITY_UNSUPPORTED"
      ? dataObj?.capability === "addToTurn"
        ? "addToTurnUnsupported"
        : dataObj?.capability === "addToTurnAttachments"
          ? "addToTurnAttachmentsUnsupported"
          : undefined
      : undefined;
  const mappedCategory =
    capabilityCategory ??
    (authRecovery && PROVIDER_AUTH_CATEGORIES[authRecovery.reason]) ??
    BUSINESS_CODE_CATEGORIES[businessCode] ??
    STORAGE_CODE_CATEGORIES[businessCode] ??
    pluginCategory(businessCode, raw);

  let category: ErrorCategory;
  if (mappedCategory) {
    category = mappedCategory;
  } else if (PRIVACY_BLOCK_RE.test(`${codeText} ${String(dataCode ?? "")} ${haystack}`)) {
    category = "privacyBlocked";
  } else if (SOURCE_UNAVAILABLE_RE.test(haystack)) {
    category = "sourceUnavailable";
  } else if (PROFILE_IN_USE_RE.test(haystack)) {
    category = "browserProfileInUse";
  } else if (LOCAL_ONLY_RE.test(haystack)) {
    category = "localOnly";
  } else if (LEAD_NOT_ALLOWED_RE.test(codeText) || LEAD_NOT_ALLOWED_RE.test(haystack)) {
    category = "leadModelNotAllowed";
  } else if (NO_LEAD_CANDIDATE_RE.test(codeText) || NO_LEAD_CANDIDATE_RE.test(haystack)) {
    category = "noLeadCandidate";
  } else if (status === 429 || RATE_LIMIT_RE.test(haystack)) {
    category = QUOTA_RE.test(haystack) ? "quota" : "rateLimit";
  } else if (CONTEXT_RE.test(haystack)) {
    category = "contextTooLong";
  } else if (status === 401 || status === 403 || AUTH_RE.test(haystack)) {
    category = "auth";
  } else if (MODEL_UNAVAILABLE_RE.test(haystack) || (status === 404 && /model/i.test(haystack))) {
    category = "modelUnavailable";
  } else if (TIMEOUT_RE.test(haystack) || status === 408 || status === 504) {
    category = "timeout";
  } else if ((status !== undefined && status >= 500) || SERVER_RE.test(haystack)) {
    category = "server";
  } else if (DISCONNECTED_RE.test(haystack)) {
    category = "disconnected";
  } else if (NETWORK_RE.test(haystack)) {
    category = "network";
  } else {
    category = "unknown";
  }

  const resetMinutes =
    category === "quota" || category === "rateLimit" ? parseResetMinutes(raw, now) : undefined;
  const reason = category === "unknown" ? toSafeReason(extracted ?? raw) : undefined;
  return {
    category,
    ...(resetMinutes !== undefined ? { resetMinutes } : {}),
    ...(reason ? { reason } : {}),
    raw,
  };
}

const defaultT: TFunction = ((...args: Parameters<TFunction>) =>
  i18n.t(...args)) as unknown as TFunction;

function formatResetLabel(minutes: number, t: TFunction): string {
  if (minutes < 1) return t("humanError.resetSoon");
  if (minutes < 90) return t("humanError.resetInMinutes", { count: minutes });
  return t("humanError.resetInHours", { count: Math.round(minutes / 60) });
}

/** Localized, user-facing representation of any thrown value / raw error string. */
export function humanizeError(
  input: unknown,
  t: TFunction = defaultT,
  now: number = Date.now(),
): HumanizedError {
  const c = classifyError(input, now);
  let title: string;
  let hint: string | undefined;
  let suggestSwitchModel = false;
  switch (c.category) {
    case "quota":
    case "rateLimit": {
      const base = t(c.category === "quota" ? "humanError.quota" : "humanError.rateLimit");
      title =
        c.resetMinutes !== undefined
          ? t("humanError.titleWithReset", {
              title: base,
              reset: formatResetLabel(c.resetMinutes, t),
            })
          : base;
      hint = t("humanError.switchModelHint");
      suggestSwitchModel = true;
      break;
    }
    case "modelUnavailable":
      title = t("humanError.modelUnavailable");
      hint = t("humanError.switchModelHint");
      suggestSwitchModel = true;
      break;
    case "sourceUnavailable":
      title = t("humanError.sourceUnavailable");
      hint = t("humanError.sourceUnavailableHint");
      break;
    case "providerAuthNotInstalled":
    case "providerAuthOutdated":
    case "providerAuthTimeout":
    case "providerAuthFailed":
    case "runtimeDownloadFailed":
    case "runtimeIntegrityMismatch":
    case "runtimeUnsupportedPlatform":
    case "addToTurnUnsupported":
    case "addToTurnAttachmentsUnsupported":
    case "storagePlanExpired":
    case "storageRunActive":
    case "storageRunNotWaiting":
      title = t(`humanError.${c.category}`);
      hint = t(`humanError.${c.category}Hint`);
      break;
    case "privacyBlocked":
      title = t("humanError.privacyBlocked");
      hint = t("humanError.privacyBlockedHint");
      break;
    case "leadModelNotAllowed":
      title = t("humanError.leadModelNotAllowed");
      hint = t("humanError.leadModelNotAllowedHint");
      break;
    case "noLeadCandidate":
      title = t("humanError.noLeadCandidate");
      hint = t("humanError.noLeadCandidateHint");
      break;
    case "contextTooLong":
      title = t("humanError.contextTooLong");
      hint = t("humanError.contextTooLongHint");
      break;
    case "auth":
      title = t("humanError.auth");
      break;
    case "server":
      title = t("humanError.server");
      break;
    case "timeout":
      title = t("humanError.timeout");
      break;
    case "disconnected":
      title = t("humanError.disconnected");
      break;
    case "network":
      title = t("humanError.network");
      break;
    case "autopilotNotRunning":
    case "autopilotSwitchFailed":
    case "autopilotUnknownDriver":
    case "worktreeInUse":
      title = t(`humanError.${c.category}`);
      break;
    case "browserProfileInUse":
    case "localOnly":
      title = t(`humanError.${c.category}`);
      break;
    case "browserProfilesBusy": {
      const profiles = (input as { data?: { profiles?: unknown } }).data?.profiles;
      title = t("humanError.browserProfilesBusy", {
        list: new Intl.ListFormat(i18n.language).format(
          Array.isArray(profiles) ? profiles.map(String) : [],
        ),
      });
      break;
    }
    case "pluginEntryNotFound": {
      title = t("humanError.pluginEntryNotFound");
      const available = (input as { data?: { available?: unknown } } | null)?.data?.available;
      hint =
        Array.isArray(available) && available.length > 0
          ? t("humanError.pluginEntryAvailable", { list: available.join(", ") })
          : t("humanError.pluginEntryNone");
      break;
    }
    case "pluginSourceNotFound":
    case "pluginSourceInvalid":
    case "pluginAlreadyInstalled":
    case "pluginNotInstalled":
    case "pluginIdInvalid":
    case "pluginLoadFailed":
    case "pluginGitFailed":
    case "pluginGitMissing":
      title = t(`humanError.${c.category}`);
      hint = t(`humanError.${c.category}Hint`);
      break;
    default:
      title = t("humanError.unknown");
      hint = c.reason;
      break;
  }
  return { ...c, title, ...(hint ? { hint } : {}), suggestSwitchModel };
}

/** One-line localized message for toasts, inline validation and notifications. */
export function formatUserError(input: unknown, t: TFunction = defaultT): string {
  const h = humanizeError(input, t);
  if (!h.hint) return h.title;
  return h.category === "unknown"
    ? t("humanError.withReason", { title: h.title, reason: h.hint })
    : t("humanError.sentence", { title: h.title, hint: h.hint });
}

/** Like {@link formatUserError} but passes through empty input as `undefined`. */
export function formatUserErrorOptional(
  input: string | null | undefined,
  t: TFunction = defaultT,
): string | undefined {
  return input?.trim() ? formatUserError(input, t) : undefined;
}
