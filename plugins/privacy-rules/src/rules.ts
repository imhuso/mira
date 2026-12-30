/**
 * Deterministic detection rules, ported from magpie's `internal/redact`
 * (https://github.com/yetone/magpie, MIT License, Copyright (c) 2026 yetone).
 */
import type { PrivacyFinding, PrivacyKindDescriptor } from "@mira/privacy-api";

export const PRIVACY_RULE_KINDS: readonly PrivacyKindDescriptor[] = [
  { kind: "PRIVATE_KEY", category: "secret", label: { zh: "私钥", en: "Private key" } },
  { kind: "API_KEY", category: "secret", label: { zh: "API 密钥", en: "API key" } },
  { kind: "TOKEN", category: "secret", label: { zh: "访问令牌", en: "Access token" } },
  { kind: "PASSWORD", category: "secret", label: { zh: "密码", en: "Password" } },
  { kind: "SECRET", category: "secret", label: { zh: "其他密钥", en: "Other secret" } },
  { kind: "EMAIL", category: "personal", label: { zh: "邮箱", en: "Email" } },
  { kind: "PHONE", category: "personal", label: { zh: "手机号", en: "Phone number" } },
  { kind: "ID_CARD", category: "personal", label: { zh: "身份证号", en: "ID card number" } },
  { kind: "BANK_CARD", category: "personal", label: { zh: "银行卡号", en: "Bank card number" } },
];

interface Rule {
  readonly kind: string;
  /** Must carry `g` and `d`; the value is group 1 when present, else the whole match. */
  readonly re: RegExp;
  /** Cheap precheck: one of these must occur in the text. */
  readonly markers?: readonly string[];
  readonly accept?: (value: string, text: string, start: number, end: number) => boolean;
}

const SECRET_NAMES =
  "password|passwd|passphrase|secret|token|api[-_]?key|apikey|access[-_]?key|private[-_]?key|auth[-_]?key|credential";
const SECRET_FIELD_RE = new RegExp(`(?:${SECRET_NAMES})s?$`, "i");
/** Names that contain a secret word but hold counts, identifiers or public values. */
const PLAIN_FIELD_RE =
  /(?:max|min|num|total|input|output|prompt|completion|cache|cached|reasoning|page|next|sync|cursor|continuation)[-_]?(?:\w+[-_]?)?tokens?$|public[-_]?key$|tokens$|(?:key|token|secret)[-_]?(?:id|name|type|count|path|file|url|env|ref)$/i;
const QUOTE = `(?:\\\\?["'\`])?`;
const VALUE = `[^\\s"'\`,;<>(){}\\[\\]\\\\]`;

/** `$VAR`, `${VAR}`, `{{...}}`, `<your-key>`, `process.env.X`, masked runs: references, not values. */
function isReference(v: string): boolean {
  return (
    /^[$%<{]/.test(v) ||
    v.includes("${") ||
    v.includes("{{") ||
    /^(?:process\.env|import\.meta|os\.environ|env\.|secrets?\.|op:\/\/|secret:\/\/)/i.test(v) ||
    /^([*x.•_-])\1+$/i.test(v) ||
    /^(?:your|example|changeme|placeholder|undefined|required|optional|redacted)/i.test(v)
  );
}

function isRandomLooking(v: string): boolean {
  return /\d/.test(v) && /[A-Za-z]/.test(v);
}

/** A dashed run of plain words (`sk-learn-pipeline-example-name`) is a slug, not a key. */
function isSlug(v: string): boolean {
  return v.split(/[-_]/).every((part) => /^(?:[a-z]*|\d{1,4})$/.test(part));
}

function isSecretValue(v: string): boolean {
  if (v.length < 8 || isReference(v)) return false;
  if (/^(?:https?:\/\/|\.{0,2}\/|~\/)/.test(v)) return false;
  if (/^\d+(?:\.\d+)*$/.test(v) && v.length < 12) return false;
  if (/^\d{4}-\d{2}-\d{2}/.test(v)) return false;
  // Code: `token = getToken`, `password: string`, `secret = config.secret`.
  if (/^[A-Za-z_][\w$]*(?:\??\.[A-Za-z_][\w$]*)*[!?]?$/.test(v) && !isRandomLooking(v))
    return false;
  return true;
}

function fieldNameBefore(text: string, start: number): string {
  const head = text.slice(Math.max(0, start - 120), start);
  const assigned = /([A-Za-z_][\w.-]*)\\?["'`]?[ \t]*[:=][ \t]*(?:\\?["'`])?$/.exec(head);
  if (assigned) return assigned[1]!;
  const element = /<([A-Za-z_][\w.-]*)(?:\s[^<>]*)?>\s*$/.exec(head);
  return element?.[1] ?? "";
}

/**
 * Code that names a secret is no secret: `opts.token2`, `sha256Hex (input)`, a type
 * `Uint8Array;` or a union member `Base64Str | null` (magpie `code_test.go`). Quoted values and
 * values at the end of a line stay secret candidates.
 */
function isCodeValue(v: string, text: string, start: number, end: number): boolean {
  if (/^[A-Za-z_][\w$]*(?:\??\.[A-Za-z_][\w$]*)+[!?]?$/.test(v)) return true;
  if (/^[A-Za-z_][\w$]*[!?]?$/.test(v) && /^\s*\(/.test(text.slice(end, end + 4))) return true;
  if (/^[A-Z][A-Za-z0-9_]*$/.test(v) && /\d/.test(v) && !/["'`]$/.test(text.slice(0, start))) {
    return /^\s*[|;,})]/.test(text.slice(end, end + 4));
  }
  return false;
}

function isNamedSecret(v: string, text: string, start: number): boolean {
  return (
    isSecretValue(v) &&
    !isCodeValue(v, text, start, start + v.length) &&
    !PLAIN_FIELD_RE.test(fieldNameBefore(text, start))
  );
}

function isLuhn(v: string): boolean {
  const digits = v.replace(/\D/g, "");
  if (digits.length < 15 || digits.length > 19) return false;
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = digits.charCodeAt(digits.length - 1 - i) - 48;
    if (i % 2 === 1 && (d *= 2) > 9) d -= 9;
    sum += d;
  }
  return sum % 10 === 0;
}

const ID_WEIGHTS = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
function isChineseId(v: string): boolean {
  let sum = 0;
  for (let i = 0; i < 17; i++) sum += (v.charCodeAt(i) - 48) * ID_WEIGHTS[i]!;
  return "10X98765432"[sum % 11] === v[17]!.toUpperCase();
}

/**
 * Words that name an id when they sit right before a number in prose, and units/currencies that
 * make it an amount or a count. Ported from magpie's `phone.go`.
 */
const ID_WORDS = [
  "number",
  "request",
  "session",
  "commit",
  "invoice",
  "ticket",
  "offset",
  "nonce",
  "trace",
  "build",
  "block",
  "order",
  "span",
  "item",
  "seed",
  "task",
  "user",
  "sku",
  "uid",
  "req",
  "job",
  "run",
  "seq",
  "pid",
  "txn",
  "tx",
  "id",
  "no",
  "no.",
  "#",
  "订单编号",
  "快递单号",
  "运单号",
  "订单号",
  "流水号",
  "工单号",
  "交易号",
  "账单号",
  "批次号",
  "订单",
  "单号",
  "编号",
  "工单",
  "序号",
  "批号",
  "id号",
];
const PHONE_FIELD_RE =
  /phone|mobile|tel|telephone|cell|contact|whatsapp|sms|msisdn|fax|手机|电话|電話|联系|聯繫|联络/i;
const COUNT_UNIT_RE =
  /^(?:\.\d|\s*(?:%|ns\/op|b\/op|allocs\/op|ns|us|µs|ms|secs?|seconds?|mins?|minutes?|hours?|hrs?|bytes?|kb|kib|mb|mib|gb|gib|tb|tib|bits?|tokens?|rows?|lines?|items?|records?|entries|ops|条|个|次|元|字节|毫秒|纳秒|微秒|秒|行|笔|万|亿))/i;
const CURRENCY_BEFORE_RE = /(?:[$¥￥€£]|\b(?:usd|cny|rmb|eur|gbp))\s*$/i;

const HEX_OR_HYPHEN = /[0-9a-fA-F-]/;

/**
 * True when the span is only a piece of a hex/hyphen id (a UUID or 32+ hex digits), such as a
 * phone-shaped run inside a UUID. A whole id is not a phone, card or id card either.
 */
function isInsideIdRun(text: string, start: number, end: number): boolean {
  let l = start;
  let r = end;
  while (l > 0 && HEX_OR_HYPHEN.test(text[l - 1]!)) l--;
  while (r < text.length && HEX_OR_HYPHEN.test(text[r]!)) r++;
  while (l < r && text[l] === "-") l++;
  while (r > l && text[r - 1] === "-") r--;
  const run = text.slice(l, r);
  const uuid = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(
    run,
  );
  const hex = /^[0-9a-fA-F]{32,}$/.test(run);
  return (uuid || hex) && (start > l || end < r);
}

/** A word from ID_WORDS right before the number in prose (`order 139…`, `订单号 139…`, `#139…`). */
function idWordBefore(text: string, start: number): boolean {
  let before = text
    .slice(Math.max(0, start - 32), start)
    .toLowerCase()
    .replace(/[ \t("'“「_\-：:，,、;]+$/, "");
  before = before.replace(/[是为為]?$/, "").replace(/[ \t]+$/, "");
  for (const word of ID_WORDS) {
    if (!before.endsWith(word)) continue;
    const rest = before.slice(0, before.length - word.length);
    const prev = rest[rest.length - 1] ?? "";
    if (word[0]! < "\x80" && /[a-z0-9_]/.test(prev)) continue;
    return true;
  }
  return false;
}

function isPhone(v: string, text: string, start: number, end: number): boolean {
  if (v.length > 11) return true; // carries +86 / 86
  if (isInsideIdRun(text, start, end)) return false;
  if (start > 0 && text[start - 1] === "#") return false;
  if (CURRENCY_BEFORE_RE.test(text.slice(Math.max(0, start - 8), start))) return false;
  if (COUNT_UNIT_RE.test(text.slice(end, end + 16))) return false;
  if (start > 0 && text[start - 1] === "/") {
    // A path's piece is named by the piece before it: /api/users/150…/profile is an id.
    const seg = /([^/]+)\/$/.exec(text.slice(Math.max(0, start - 80), start))?.[1] ?? "";
    return PHONE_FIELD_RE.test(seg);
  }
  const name = fieldNameBefore(text, start);
  if (name) return PHONE_FIELD_RE.test(name) || name.toLowerCase() === "number";
  return !idWordBefore(text, start);
}

function isNotIdentifier(_v: string, text: string, start: number): boolean {
  return !idWordBefore(text, start);
}

const FILE_TLD_RE =
  /\.(?:png|jpe?g|gif|svg|webp|ts|tsx|js|jsx|mjs|css|json|md|py|go|rs|sh|lock|map)$/i;
function isEmail(v: string, text: string, _start: number, end: number): boolean {
  // `git@github.com:owner/repo` is a remote and `logo@2x.png` a file.
  return !FILE_TLD_RE.test(v) && !/^git@/i.test(v) && !/^:[\w~/]/.test(text.slice(end, end + 2));
}

const TOKEN_START = "(?<![A-Za-z0-9_-])";
const TOKEN_END = "(?![A-Za-z0-9_-])";
const token = (body: string) => new RegExp(`${TOKEN_START}${body}${TOKEN_END}`, "gd");

const RULES: readonly Rule[] = [
  {
    kind: "PRIVATE_KEY",
    re: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----[\s\S]+?-----END (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/dg,
    markers: ["PRIVATE KEY"],
  },
  {
    kind: "API_KEY",
    re: token("sk-(?:ant-|proj-|or-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}"),
    markers: ["sk-"],
    accept: (v) => !isSlug(v),
  },
  { kind: "API_KEY", re: token("[a-z]{2,4}_sk_[A-Za-z0-9_-]{20,}"), markers: ["_sk_"] },
  {
    kind: "API_KEY",
    re: token("ark-[A-Za-z0-9][A-Za-z0-9_-]{15,}"),
    markers: ["ark-"],
    accept: (v) => !isSlug(v),
  },
  {
    kind: "API_KEY",
    re: token(
      "(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,}|glpat-[A-Za-z0-9_-]{20,})",
    ),
    markers: ["ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_", "glpat-"],
  },
  { kind: "API_KEY", re: token("AIza[0-9A-Za-z_-]{35}"), markers: ["AIza"] },
  { kind: "API_KEY", re: token("xox[abposr]-[0-9A-Za-z-]{10,}"), markers: ["xox"] },
  { kind: "API_KEY", re: token("(?:sk|rk)_live_[0-9A-Za-z]{20,}"), markers: ["_live_"] },
  {
    kind: "API_KEY",
    re: /(?<![A-Za-z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Za-z0-9])/dg,
    markers: ["AKIA", "ASIA"],
  },
  {
    kind: "API_KEY",
    re: token(
      "(?:hf_[A-Za-z0-9]{30,}|gsk_[A-Za-z0-9]{40,}|xai-[A-Za-z0-9]{40,}|npm_[A-Za-z0-9]{36}|pypi-[A-Za-z0-9_-]{50,}|dop_v1_[a-f0-9]{64}|SG\\.[A-Za-z0-9_-]{22}\\.[A-Za-z0-9_-]{43})",
    ),
    markers: ["hf_", "gsk_", "xai-", "npm_", "pypi-", "dop_v1_", "SG."],
  },
  {
    kind: "API_KEY",
    re: token("(?:cf(?:ut|at|k|oat)_[A-Za-z0-9_-]{40,}|v1\\.0-[A-Za-z0-9]{16,}-[A-Za-z0-9]{40,})"),
    markers: ["cfut_", "cfat_", "cfk_", "cfoat_", "v1.0-"],
  },
  { kind: "TOKEN", re: token("ya29\\.[A-Za-z0-9_.-]{19,}[A-Za-z0-9_-]"), markers: ["ya29."] },
  { kind: "TOKEN", re: /(?<![A-Za-z0-9_:/.-])1\/\/0[A-Za-z0-9_-]{20,}/dg, markers: ["1//0"] },
  { kind: "TOKEN", re: token("eyJhIjoi[A-Za-z0-9+/_-]{40,}={0,2}"), markers: ["eyJhIjoi"] },
  {
    kind: "TOKEN",
    re: token("eyJ[A-Za-z0-9_-]{8,}\\.eyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}"),
    markers: ["eyJ"],
  },
  {
    kind: "PASSWORD",
    re: /(?<![A-Za-z0-9+.-])[A-Za-z][A-Za-z0-9+.-]{0,30}:\/\/[^\s:@/?#"'<>]*:([^\s/?#"'<>]{3,})@/dg,
    markers: ["://"],
    accept: (v) => !isReference(v),
  },
  {
    kind: "SECRET",
    re: /(?:^|[\s"'])(?:proxy-)?(?:authorization|cookie)\\?["']?[ \t]*:[ \t]*\\?["']?((?:Bearer |Basic |Token )?[^\s"'\\][^\r\n"'\\]{7,})/gimd,
    markers: ["uthorization", "ookie", "UTHORIZATION", "OOKIE"],
    accept: (v) =>
      !isReference(v.replace(/^(?:Bearer|Basic|Token) /i, "")) &&
      !/^(?:string|required)\b/i.test(v),
  },
  {
    kind: "SECRET",
    re: new RegExp(
      `(?<![A-Za-z0-9_.-])[A-Za-z0-9_.-]{0,64}?(?:${SECRET_NAMES})[A-Za-z0-9_.-]{0,32}${QUOTE}[ \\t]*[:=][ \\t]*${QUOTE}(${VALUE}{8,})`,
      "gid",
    ),
    markers: ["=", ":"],
    accept: isNamedSecret,
  },
  {
    kind: "SECRET",
    re: new RegExp(
      `(?<![A-Za-z0-9_.-])[A-Za-z0-9_.-]{0,64}_(?:KEY|PASS|PWD)${QUOTE}[ \\t]*[:=][ \\t]*${QUOTE}(${VALUE}{8,})`,
      "gd",
    ),
    markers: ["_KEY", "_PASS", "_PWD"],
    accept: isNamedSecret,
  },
  {
    kind: "SECRET",
    re: new RegExp(
      `(?<![A-Za-z0-9_.-])key${QUOTE}[ \\t]*[:=][ \\t]*${QUOTE}(${VALUE}{16,})`,
      "gid",
    ),
    markers: ["key", "Key", "KEY"],
    accept: (v) => isSecretValue(v) && isRandomLooking(v) && !isSlug(v),
  },
  {
    kind: "PASSWORD",
    re: /(?:密码|密碼|口令|パスワード|비밀번호)[ \t]*(?:[是为為]|[:：=])[ \t]*[:：]?[ \t]*["'“「`]?([^\s"'”」`，。；、,;]{4,})/dg,
    markers: ["密码", "密碼", "口令", "パスワード", "비밀번호"],
    accept: (v) => !isReference(v) && /[A-Za-z0-9]/.test(v),
  },
  {
    kind: "SECRET",
    re: /(?:密钥|密鑰|金鑰|令牌|秘钥)[ \t]*(?:[是为為]|[:：=])[ \t]*[:：]?[ \t]*["'“「`]?([A-Za-z0-9_\-/+=.~!@#%^&*]{6,})/dg,
    markers: ["密钥", "密鑰", "金鑰", "令牌", "秘钥"],
    accept: (v) => !isReference(v) && /\d/.test(v),
  },
  {
    kind: "EMAIL",
    re: /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}(?![A-Za-z0-9])/dg,
    markers: ["@"],
    accept: isEmail,
  },
  {
    kind: "ID_CARD",
    re: /(?<![A-Za-z0-9])[1-9]\d{5}(?:18|19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?![A-Za-z0-9])/dg,
    accept: (v, text, start, end) =>
      isChineseId(v) && !isInsideIdRun(text, start, end) && isNotIdentifier(v, text, start),
  },
  {
    kind: "PHONE",
    re: /(?<![A-Za-z0-9])(?:\+?86[- ]?)?1[3-9]\d{9}(?![A-Za-z0-9])/dg,
    accept: isPhone,
  },
  {
    kind: "BANK_CARD",
    re: /(?<![A-Za-z0-9.])[3-6]\d{3}(?:[ -]?\d{4}){2,3}(?:[ -]?\d{1,3})?(?![A-Za-z0-9])/dg,
    accept: (v, text, start, end) =>
      isLuhn(v) && !isInsideIdRun(text, start, end) && isNotIdentifier(v, text, start),
  },
];

export function detectByRules(
  text: string,
  kinds: ReadonlySet<string>,
  field?: string,
): readonly PrivacyFinding[] {
  if (
    field &&
    kinds.has("SECRET") &&
    SECRET_FIELD_RE.test(field) &&
    !PLAIN_FIELD_RE.test(field) &&
    !/\s/.test(text) &&
    isSecretValue(text) &&
    !isCodeValue(text, text, 0, text.length)
  ) {
    return [{ start: 0, end: text.length, kind: "SECRET" }];
  }
  const found: PrivacyFinding[] = [];
  for (const rule of RULES) {
    if (!kinds.has(rule.kind)) continue;
    if (rule.markers && !rule.markers.some((m) => text.includes(m))) continue;
    for (const match of text.matchAll(rule.re)) {
      const value = match[1] ?? match[0];
      const start =
        match[1] === undefined
          ? match.index
          : (match.indices?.[1]?.[0] ?? match.index + match[0].lastIndexOf(value));
      const end = start + value.length;
      if (rule.accept && !rule.accept(value, text, start, end)) continue;
      found.push({ start, end, kind: rule.kind });
    }
  }
  return found;
}
