/**
 * Turns an `ask` tool call (form spec + JSON answers) into user-facing
 * question → answer pairs, so the stream shows what was asked and what the
 * user replied instead of raw HTML / field JSON / answer JSON.
 */

export interface AskDisplayItem {
  readonly question: string;
  readonly answer: string;
}

export type AskDisplayStatus =
  | "answered"
  | "cancelled"
  | "superseded"
  | "timedOut"
  | "lead"
  | "pending";

export interface AskDisplay {
  readonly title: string | null;
  readonly context: string | null;
  readonly status: AskDisplayStatus;
  readonly items: readonly AskDisplayItem[];
}

interface FieldInfo {
  readonly label: string;
  readonly options: ReadonlyMap<string, string>;
}

type Obj = Readonly<Record<string, unknown>>;

/** Narrows to a plain object view; callers still check each field they use. */
const asObject = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

const BLOCK_BREAK = /<\s*(?:br|\/p|\/li|\/h[1-6]|\/div|\/tr)\s*\/?>/gi;
const ENTITIES: Readonly<Record<string, string>> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#39;": "'",
  "&nbsp;": " ",
};

/** Plain-text rendering of the sanitized ask HTML (tags dropped, blocks become lines). */
export function askHtmlToText(html: string): string {
  return html
    .replace(BLOCK_BREAK, "\n")
    .replace(/<li[^>]*>/gi, "• ")
    .replace(/<[^>]+>/g, "")
    .replace(/&(?:amp|lt|gt|quot|#39|nbsp);/g, (m) => ENTITIES[m] ?? m)
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function parseFields(raw: unknown): Map<string, FieldInfo> {
  const fields = new Map<string, FieldInfo>();
  if (!Array.isArray(raw)) return fields;
  for (const f of raw) {
    if (!asObject(f) || typeof f.name !== "string") continue;
    const options = new Map<string, string>();
    if (Array.isArray(f.options)) {
      for (const o of f.options) {
        if (asObject(o) && typeof o.value === "string") {
          options.set(o.value, typeof o.label === "string" ? o.label : o.value);
        }
      }
    }
    fields.set(f.name, {
      label: typeof f.label === "string" && f.label.trim() ? f.label.trim() : f.name,
      options,
    });
  }
  return fields;
}

function formatAnswer(value: unknown, field: FieldInfo | undefined): string {
  if (Array.isArray(value)) {
    return value.map((v) => formatAnswer(v, field)).filter(Boolean).join("、");
  }
  if (typeof value === "string") return field?.options.get(value) ?? value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (value === null || value === undefined) return "";
  return JSON.stringify(value);
}

function parseOutput(output: string): Record<string, unknown> | null {
  const trimmed = output.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return asObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function extractAskDisplay(input: unknown, outputText: string): AskDisplay | null {
  if (!asObject(input)) return null;
  const title = typeof input.title === "string" && input.title.trim() ? input.title.trim() : null;
  const contextSource =
    typeof input.html === "string" && input.html.trim()
      ? askHtmlToText(input.html)
      : typeof input.description === "string"
        ? input.description.trim()
        : "";
  const context = contextSource || null;
  const fields = parseFields(input.fields);

  if (!outputText.trim()) return { title, context, status: "pending", items: [] };
  const out = parseOutput(outputText);
  if (!out) return null;

  if (out.cancelled === true) {
    const status: AskDisplayStatus =
      out.reason === "user_sent_new_message"
        ? "superseded"
        : out.timedOut === true
          ? "timedOut"
          : "cancelled";
    return { title, context, status, items: [] };
  }
  if (out.answeredBy === "lead") {
    const answer = formatAnswer(out.answer, undefined);
    return {
      title,
      context,
      status: "lead",
      items: answer ? [{ question: title ?? "", answer }] : [],
    };
  }
  if (out.intercepted === true) return null;

  const items: AskDisplayItem[] = [];
  for (const [key, value] of Object.entries(out)) {
    if (key === "timedOut") continue;
    const field = fields.get(key);
    // Keys outside the declared form (control flags, extra metadata) aren't user answers.
    if (!field && fields.size > 0) continue;
    const answer = formatAnswer(value, field);
    if (!answer) continue;
    items.push({ question: field?.label ?? key, answer });
  }
  return { title, context, status: out.timedOut === true ? "timedOut" : "answered", items };
}
