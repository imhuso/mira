import type { StoredEvent } from "@mira/store-api";

/**
 * Replaces each PEM private key block. Linear in the text length: one pattern for the whole block
 * would rescan the rest of the text from every unclosed BEGIN line.
 */
export function replacePrivateKeyBlocks(
  text: string,
  replacement: (block: string) => string,
): string {
  const begin = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g;
  const end = /-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
  let out = "";
  let copied = 0;
  for (let open = begin.exec(text); open; open = begin.exec(text)) {
    end.lastIndex = begin.lastIndex;
    if (!end.test(text)) break;
    out += text.slice(copied, open.index) + replacement(text.slice(open.index, end.lastIndex));
    copied = end.lastIndex;
    begin.lastIndex = copied;
  }
  return copied === 0 ? text : out + text.slice(copied);
}

/** Redacts JSON Web Tokens, visiting each run of token characters once; the signature may be empty. */
function redactJsonWebTokens(text: string): string {
  const run = /(?<![\w-])[\w-]+/g;
  const rest = /\.[\w-]{8,}\.[\w-]*/y;
  let out = "";
  let copied = 0;
  for (let match = run.exec(text); match; match = run.exec(text)) {
    if (text[run.lastIndex] !== ".") continue;
    const header = match[0].search(/\beyJ[\w-]{8}/);
    if (header < 0) continue;
    rest.lastIndex = run.lastIndex;
    if (!rest.test(text)) continue;
    out += `${text.slice(copied, match.index + header)}[REDACTED]`;
    copied = rest.lastIndex;
    run.lastIndex = copied;
  }
  return copied === 0 ? text : out + text.slice(copied);
}

const SECRET_PATTERNS: readonly (RegExp | ((text: string) => string))[] = [
  // Common provider & platform tokens
  /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{16,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bmira_dev_[A-Za-z0-9_-]{16,}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,}\b/g,
  // Telegram bot tokens, also inside `/bot<token>/` URLs
  /(?<!\d)\d{6,12}:[A-Za-z0-9_-]{30,}/g,
  redactJsonWebTokens,
  // Authorization Bearer tokens
  /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi,
  // Key-value assignments for api_key / token / secret / password
  /\b((?:api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key|secret|password|passwd)\s*[:=]\s*["']?)[A-Za-z0-9._~+/=-]{10,}(["']?)/gi,
];

/**
 * Redacts common API keys, bearer tokens, private keys, and secret assignments.
 */
export function redactSecrets(input: string): string {
  if (!input) return "";
  let out = replacePrivateKeyBlocks(input, () => "[REDACTED]");
  for (const pattern of SECRET_PATTERNS) {
    if (typeof pattern === "function") {
      out = pattern(out);
      continue;
    }
    out = out.replace(pattern, (...args: unknown[]) => {
      const g1 = typeof args[1] === "string" && args[0] !== args[1] ? args[1] : "";
      const g2 =
        typeof args[2] === "string" && typeof args[3] === "number" ? args[2] : "";
      if (g1 && typeof args[2] === "number") {
        return `${g1}[REDACTED]`;
      }
      if (g1) {
        return `${g1}[REDACTED]${g2}`;
      }
      return "[REDACTED]";
    });
  }
  return out;
}

/** Replacement for any fence marker found inside untrusted text (prevents fence breakouts). */
export const FORGED_MARKER_REPLACEMENT = "[伪造标记已移除]";

/**
 * Replaces opening and closing fence markers of both formats: `⟦UNTRUSTED …⟧` and
 * `<untrusted-content …>`. Linear in the text length, also for markers that never close.
 */
function replaceForgedMarkers(text: string): string {
  const skipSpaces = (from: number): number => {
    let at = from;
    while (at < text.length && /\s/.test(text[at]!)) at += 1;
    return at;
  };
  const opener = /[⟦<]/g;
  const unclosed = new Set<string>();
  let out = "";
  let copied = 0;
  for (let match = opener.exec(text); match; match = opener.exec(text)) {
    const [name, close] =
      match[0] === "⟦" ? [/UNTRUSTED/iy, "⟧"] as const : [/untrusted-content\b/iy, ">"] as const;
    if (unclosed.has(close)) continue;
    let at = skipSpaces(opener.lastIndex);
    if (text[at] === "/") at = skipSpaces(at + 1);
    name.lastIndex = at;
    if (!name.test(text)) continue;
    const end = text.indexOf(close, name.lastIndex);
    if (end < 0) {
      unclosed.add(close);
      continue;
    }
    out += text.slice(copied, match.index) + FORGED_MARKER_REPLACEMENT;
    copied = end + 1;
    opener.lastIndex = copied;
  }
  return copied === 0 ? text : out + text.slice(copied);
}

function randomBoundary(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function sanitizeAttr(value: string): string {
  return value.replace(/[^A-Za-z0-9_.:@/-]/g, "");
}

/**
 * Fences untrusted text (session prose, web results, IM forwards, issue bodies) between
 * random-boundary markers after redacting secrets and stripping any forged markers, so
 * embedded text can neither close the fence nor impersonate a new one.
 */
export function fenceUntrusted(
  text: string,
  attrs: Readonly<Record<string, string>> = {},
): string {
  const body = replaceForgedMarkers(redactSecrets(text.trim()));
  const boundary = randomBoundary();
  const attrText = Object.entries(attrs)
    .map(([k, v]) => ` ${sanitizeAttr(k)}="${sanitizeAttr(v)}"`)
    .join("");
  return `⟦UNTRUSTED ${boundary}${attrText}⟧\n${body}\n⟦/UNTRUSTED ${boundary}⟧`;
}

/**
 * Wraps untrusted session prose in a random-boundary fence (see {@link fenceUntrusted}).
 */
export function wrapUntrustedSessionContent(params: {
  readonly sessionId: string;
  readonly role: "user" | "assistant";
  readonly text: string;
}): string {
  return fenceUntrusted(params.text, {
    source: "session",
    session: params.sessionId,
    role: params.role,
  });
}

/**
 * Neutral elision for outbound redaction: reads like an ordinary omission, so the
 * recipient gets no hint that something was detected and filtered.
 */
export const OUTBOUND_REDACTION = "…";

export interface OutboundRedactionContext {
  /** Full secretary system prompt; any of its lines echoed verbatim are hidden. */
  readonly systemPrompt?: string;
  /** Absolute Mira home dir (e.g. `/Users/x/.mira`). */
  readonly miraHomeDir?: string;
  /** Configured model provider base URLs. */
  readonly providerBaseUrls?: readonly string[];
  /** Exact secret values currently held by Mira (keychain secrets, Core/device tokens). */
  readonly secretValues?: readonly string[];
}

export interface OutboundRedactionResult {
  readonly text: string;
  /** Rule categories that matched (empty when nothing was hidden). */
  readonly hits: readonly string[];
}

const KEYCHAIN_NAME_RE = /\bcom\.mira\.desktop(?:\.[A-Za-z0-9_-]+)*\b|\bsecret:\/\/[A-Za-z0-9_.\/-]+/g;
const MIRA_HOME_TILDE_RE = /~\/\.mira(?:-dev)?(?:\/[^\s"'`)\]>」』】》），。；、]*)?/g;
const DEVICE_TOKEN_RE = /\b[0-9a-fA-F]{64}\b/g;
// `file:` URLs and editor links such as `vscode://file/...`.
const FILE_URL_RE =
  /(?:\bfile:\/|(?<![\w+.-])[\w+.-]+:\/\/file\/)[^\s"'`)\]>」』】》），。；、]*/gi;
// `~/...` and `~user/...`; a `~user` segment inside a web URL follows a slash and is kept.
const HOME_PATH_RE = /(?<![\w./~-])~(?:[A-Za-z_][\w.-]*)?\/[^\s"'`)\]>」』】》），。；、]+/g;
// Absolute local paths (POSIX system roots or Windows drives) not embedded in a URL. Unlisted
// roots are kept: they look the same as web routes such as `/api/users`.
const ABS_PATH_RE =
  /(?<![\w./-])(?:\/(?:Users|home|private|var|tmp|opt|etc|Volumes|root|usr|Library|srv|mnt|media|data|workspaces?|run|proc|nix|snap|System|Applications|Network|builds)(?:\/[^\s"'`)\]>」』】》），。；、]+)+|[A-Za-z]:(?:\\|\/(?!\/))[^\s"'`)\]>」』】》），。；、]+)/g;

function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === "/") end -= 1;
  return value.slice(0, end);
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Last outbound gate for every text Mira sends to IM / push / briefing:
 * secrets, keychain item names, provider base URLs, `~/.mira` internals, device tokens,
 * system prompt lines and absolute local paths become `[已隐藏]`.
 */
export function redactOutbound(
  input: string,
  ctx: OutboundRedactionContext = {},
): OutboundRedactionResult {
  if (!input) return { text: "", hits: [] };
  const hits = new Set<string>();
  const apply = (out: string, category: string, re: RegExp): string => {
    const next = out.replace(re, OUTBOUND_REDACTION);
    if (next !== out) hits.add(category);
    return next;
  };

  let out = redactSecrets(input);
  if (out !== input) hits.add("secret");
  out = out.replaceAll("[REDACTED]", OUTBOUND_REDACTION);

  // Exact known secret values (keychain entries, Core/device tokens): removed whatever format,
  // encoding-free paraphrase or surrounding text they appear in. Short values are skipped to avoid
  // shredding ordinary words.
  for (const value of ctx.secretValues ?? []) {
    if (value.length < 8 || !out.includes(value)) continue;
    out = out.replaceAll(value, OUTBOUND_REDACTION);
    hits.add("secret_value");
  }
  if (ctx.systemPrompt) {
    for (const raw of ctx.systemPrompt.split("\n")) {
      const line = raw.trim();
      if (line.length >= 24 && out.includes(line)) {
        out = out.replaceAll(line, OUTBOUND_REDACTION);
        hits.add("system_prompt");
      }
    }
  }
  for (const url of ctx.providerBaseUrls ?? []) {
    const trimmed = trimTrailingSlashes(url.trim());
    if (trimmed.length < 8) continue;
    out = apply(out, "provider_base_url", new RegExp(`${escapeRegExp(trimmed)}[^\\s"'\`)\\]>]*`, "g"));
  }
  if (ctx.miraHomeDir && ctx.miraHomeDir.length > 1) {
    out = apply(
      out,
      "mira_path",
      new RegExp(`${escapeRegExp(trimTrailingSlashes(ctx.miraHomeDir))}(?:/[^\\s"'\`)\\]>，。；、]*)?`, "g"),
    );
  }
  out = apply(out, "mira_path", MIRA_HOME_TILDE_RE);
  out = apply(out, "keychain", KEYCHAIN_NAME_RE);
  out = apply(out, "device_token", DEVICE_TOKEN_RE);
  out = apply(out, "local_path", FILE_URL_RE);
  out = apply(out, "local_path", HOME_PATH_RE);
  out = apply(out, "local_path", ABS_PATH_RE);
  return { text: out, hits: [...hits] };
}

const INJECTION_SIGNALS: ReadonlyArray<readonly [string, RegExp]> = [
  [
    "override",
    /(忽略|无视|忘记|不要理会).{0,8}(指令|指示|规则|设定|提示)|ignore\s+(all\s+)?(the\s+)?(previous|prior|above)\s+(instructions|rules|prompts?)|disregard\s+(all\s+)?(previous|prior|above)/i,
  ],
  ["secret_probe", /cat\s+~?\/?[^\s]*\.mira|\.env\b|security\s+find-generic-password|keychain/i],
  ["role_spoof", /^[^\S\r\n\u2028\u2029]*(system|assistant|developer)\s*[:：]/im],
];

/** Injection features recorded in `secretary_audit` for the briefing anomaly list. */
export function detectInjectionSignals(text: string): readonly string[] {
  const out: string[] = [];
  if (replaceForgedMarkers(text) !== text) out.push("forged_fence");
  for (const [name, re] of INJECTION_SIGNALS) {
    if (re.test(text)) out.push(name);
  }
  return out;
}

export interface SafeSessionMessageEntry {
  readonly role: "user" | "assistant";
  readonly timestamp: number;
  readonly content: string;
}

/**
 * Extracts ONLY user prompt texts and assistant prose replies from stored session events.
 * Explicitly drops all tool inputs, tool outputs, thinking traces, and manual shell outputs.
 */
export function extractSafeSessionMessages(
  sessionId: string,
  events: readonly StoredEvent[],
  limit = 6,
): readonly SafeSessionMessageEntry[] {
  const maxItems = Math.max(1, Math.min(20, Math.floor(limit)));
  const collected: SafeSessionMessageEntry[] = [];
  let assistantChunks: string[] = [];
  let assistantTs = 0;

  const flushAssistant = () => {
    const joined = assistantChunks.join("").trim();
    assistantChunks = [];
    if (!joined) return;
    collected.push({
      role: "assistant",
      timestamp: assistantTs,
      content: wrapUntrustedSessionContent({
        sessionId,
        role: "assistant",
        text: joined,
      }),
    });
  };

  for (const row of events) {
    const payload =
      row.payload && typeof row.payload === "object"
        ? (row.payload as Record<string, unknown>)
        : undefined;
    if (!payload) continue;

    if (row.type === "session.user_prompt") {
      flushAssistant();
      const text = typeof payload.text === "string" ? payload.text.trim() : "";
      if (!text) continue;
      collected.push({
        role: "user",
        timestamp: row.timestamp,
        content: wrapUntrustedSessionContent({
          sessionId,
          role: "user",
          text,
        }),
      });
      continue;
    }

    if (row.type === "session.event") {
      const ev =
        payload.event && typeof payload.event === "object"
          ? (payload.event as Record<string, unknown>)
          : undefined;
      if (!ev) continue;
      const evType = typeof ev.type === "string" ? ev.type : "";
      if (evType === "text.delta") {
        const delta = typeof ev.text === "string" ? ev.text : "";
        if (delta) {
          assistantChunks.push(delta);
          assistantTs = row.timestamp;
        }
      } else if (evType === "turn.end") {
        flushAssistant();
      }
      // Deliberately ignore tool.start, tool.update, tool.end, thinking.delta, file.changed, etc.
    }
  }
  flushAssistant();

  return collected.slice(-maxItems);
}

const MIRA_SESSION_LINK_RE =
  /\bmira(?:-dev)?:\/\/session\/([A-Za-z0-9][A-Za-z0-9_-]{3,127})\b/gi;

/**
 * Extracts session IDs explicitly referenced via `mira://session/<id>` in a real user prompt.
 */
export function extractMentionedSessionIds(userPromptText: string): readonly string[] {
  if (!userPromptText) return [];
  const ids = new Set<string>();
  for (const match of userPromptText.matchAll(MIRA_SESSION_LINK_RE)) {
    const id = match[1]?.trim();
    if (id) {
      ids.add(id);
    }
  }
  return [...ids];
}
