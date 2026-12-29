/**
 * Reads the JSON a subagent report body carries, including bodies stored before Core
 * kept truncated JSON parseable (cut mid-string, fence never closed).
 */

/** Appended by Core to a truncated item body; an instruction for the lead, not for people. */
const TRUNCATION_NOTE_RE = /\s*_\(Truncated to [\d,]+ chars\.[^\n]*\)_\s*$/;

const FENCED_JSON_RE = /^```(?:json)?[ \t]*\n([\s\S]*?)\n```(?:[ \t]*\n([\s\S]*))?$/i;
const OPEN_FENCE_RE = /^```(?:json)?[ \t]*\n/i;

/** `{` followed by a (possibly cut) quoted key, or nothing at all. */
const OBJECT_START_RE = /^\{\s*(?:"(?:[^"\\]|\\.)*(?:"\s*(?::|$)|\\?$)|\}|$)/;
const OBJECT_ARRAY_START_RE = /^\[\s*\{\s*(?:"|\}|$)/;

const PRIMARY_STRING_RE =
  /"(summary|result|output|message|error)"\s*:\s*"((?:[^"\\]|\\.)*)/;

export interface ReportJson {
  readonly value: unknown;
  /** Source text of the JSON part. */
  readonly json: string;
  /** Prose after the JSON part. */
  readonly rest: string;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function stripTruncationNote(text: string): {
  readonly text: string;
  readonly truncated: boolean;
} {
  const stripped = text.replace(TRUNCATION_NOTE_RE, "");
  return { text: stripped, truncated: stripped !== text };
}

function tryParse(json: string): unknown {
  try {
    return JSON.parse(json) as unknown;
  } catch {
    return undefined;
  }
}

interface JsonScan {
  /** Index just past the first complete value; undefined when the text ends first. */
  readonly end?: number;
  /** The text closed at the point where it was cut, most complete first. */
  readonly repairs: readonly string[];
}

function scanJson(text: string): JsonScan {
  const closers: string[] = [];
  let inString = false;
  let escaped = false;
  let safeEnd = 0;
  let safeClosers = "";
  const closeAll = () => [...closers].reverse().join("");

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{" || ch === "[") {
      closers.push(ch === "{" ? "}" : "]");
      safeEnd = i + 1;
      safeClosers = closeAll();
    } else if (ch === "}" || ch === "]") {
      closers.pop();
      if (closers.length === 0) return { end: i + 1, repairs: [] };
    } else if (ch === ",") {
      safeEnd = i;
      safeClosers = closeAll();
    }
  }

  const open = escaped ? text.slice(0, -1) : text;
  return {
    repairs: [
      inString
        ? `${open.replace(/\\u[0-9a-fA-F]{0,3}$/, "").replace(/…$/, "")}…"${closeAll()}`
        : `${text}${closeAll()}`,
      `${text.slice(0, safeEnd)}${safeClosers}`,
    ],
  };
}

/** Last resort for JSON that cannot be closed: the first readable text field. */
function recoverPrimaryString(text: string): Record<string, unknown> {
  const match = PRIMARY_STRING_RE.exec(text);
  const value = match ? tryParse(`"${match[2]!}"`) : undefined;
  return match && typeof value === "string" ? { [match[1]!]: value } : {};
}

function readBareJson(text: string): ReportJson | undefined {
  if (text.startsWith("[") && text.endsWith("]")) {
    const value = tryParse(text);
    if (value !== undefined) return { value, json: text, rest: "" };
  }
  if (!OBJECT_START_RE.test(text) && !OBJECT_ARRAY_START_RE.test(text)) return undefined;

  const scan = scanJson(text);
  if (scan.end !== undefined) {
    const json = text.slice(0, scan.end);
    const value = tryParse(json);
    if (value !== undefined) return { value, json, rest: text.slice(scan.end).trim() };
  }
  for (const repair of scan.repairs) {
    const value = tryParse(repair);
    if (value !== undefined) return { value, json: text, rest: "" };
  }
  return { value: recoverPrimaryString(text), json: text, rest: "" };
}

/** Returns undefined when the text is prose rather than (possibly damaged) JSON. */
export function readReportJson(text: string): ReportJson | undefined {
  const trimmed = text.trim();
  const fenced = FENCED_JSON_RE.exec(trimmed);
  if (fenced) {
    const inner = readBareJson(fenced[1]!.trim());
    if (!inner) return undefined;
    const rest = [inner.rest, fenced[2]?.trim()].filter(Boolean).join("\n\n");
    return { ...inner, rest };
  }
  return readBareJson(trimmed.replace(OPEN_FENCE_RE, "").trim());
}
