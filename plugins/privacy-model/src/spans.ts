import type { PrivacyFinding, PrivacyKindDescriptor } from "@mira/privacy-api";
import type { ModelSpan } from "./classifier.ts";

/**
 * Only what rules cannot find. The model also labels keys, emails and phone numbers, but the
 * rules find those with far fewer mistakes.
 */
export const PRIVACY_MODEL_KINDS: readonly PrivacyKindDescriptor[] = [
  { kind: "PERSON", category: "personal", label: { zh: "姓名", en: "Name" } },
  { kind: "ADDRESS", category: "personal", label: { zh: "地址", en: "Address" } },
];

const KIND_OF: Readonly<Record<string, string>> = {
  private_person: "PERSON",
  private_address: "ADDRESS",
};

const EDGE_RE = /[\s"',;:]/;
const WORD_RE = /[A-Za-z0-9_]/;
const HAN_RE = /\p{Script=Han}/u;
const TITLE_RE = /^(.{2,}?)(?:先生|女士|小姐|老师|同学|同志|经理|总监|主任|师傅|医生|律师|教授|博士)/u;
/** Assistants and models by name: in every system prompt, and nobody's personal data. */
const ASSISTANT_RE =
  /\b(?:claude|chatgpt|gpt|codex|gemini|copilot|grok|kimi|qwen|deepseek|cursor|devin|opus|sonnet|haiku|glm|doubao|mira|magpie)\b/i;
const PARTICLE_RE = /^(?:van|von|der|den|de|da|del|della|di|du|la|le|bin|binti|al|el|y|dos|das|do|ter|ten|zu)$/;

function isPerson(text: string, start: number, end: number): boolean {
  const value = text.slice(start, end);
  if ([...value].length < 2 || !/\p{L}/u.test(value)) return false;
  // Identifiers, paths, file names, markup.
  if (/[0-9/\\@<>|=_:]|\.[A-Za-z]/.test(value) || ASSISTANT_RE.test(value)) return false;
  if (/[/\\]/.test(text[start - 1] ?? "") || /[/\\]/.test(text[end] ?? "")) return false;
  if (/[^\x00-\x7f]/.test(value)) return true;
  const words = value.split(/\s+/);
  // An acronym (API) or a product in camel case (CodeRabbit).
  if (words.length === 1 && (/^[A-Z]+$/.test(value) || /[a-z]{3}[A-Z]/.test(value))) return false;
  return words.every((word, i) => !/^[a-z]/.test(word) || (i > 0 && PARTICLE_RE.test(word)));
}

function isAddress(value: string): boolean {
  if (!/\p{L}/u.test(value) || value.includes("_")) return false;
  if (/[^\x00-\x7f]/.test(value)) return true;
  // Paths, and folder or package names written in lower case.
  if (!/\s/.test(value) && /[/\\]/.test(value)) return false;
  return /[A-Z0-9]/.test(value);
}

/** Turns what the model marked into findings, dropping what it is known to get wrong. */
export function toFindings(
  text: string,
  spans: readonly ModelSpan[],
  minScore: number,
): PrivacyFinding[] {
  const findings: PrivacyFinding[] = [];
  for (const span of spans) {
    const kind = KIND_OF[span.label];
    if (!kind || span.score < minScore) continue;
    let { start, end } = span;
    while (start < end && EDGE_RE.test(text[start]!)) start++;
    while (end > start && EDGE_RE.test(text[end - 1]!)) end--;
    if (kind === "PERSON" && HAN_RE.test(text.slice(start, end))) {
      const name = TITLE_RE.exec(text.slice(start, end))?.[1];
      if (name) end = start + name.length;
    }
    // A piece cut out of a longer word.
    const cut = (at: number) => WORD_RE.test(text[at - 1] ?? "") && WORD_RE.test(text[at] ?? "");
    if (start >= end || cut(start) || cut(end)) continue;
    if (kind === "PERSON" ? isPerson(text, start, end) : isAddress(text.slice(start, end))) {
      findings.push({ start, end, kind, confidence: span.score });
    }
  }
  return findings;
}
