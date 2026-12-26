import type { Token, Tokenizer } from "./tokenizer.ts";

/** The model's BIO tags, by output index. */
const TAGS = [
  "O",
  "B-email", "I-email", "B-phone", "I-phone", "B-account", "I-account",
  "B-payment_card", "I-payment_card", "B-ip_address", "I-ip_address",
  "B-url", "I-url", "B-common_secret", "I-common_secret",
  "B-private_address", "I-private_address", "B-private_date", "I-private_date",
  "B-private_person", "I-private_person",
] as const;

const SENTENCE_START = 0;
const SENTENCE_END = 2;
/** Tokens read at once, besides the sentence start and end. */
const WINDOW = 510;
const OVERLAP = 128;

export interface ModelSpan {
  readonly start: number;
  readonly end: number;
  readonly label: string;
  /** Least probability among its tokens. */
  readonly score: number;
}

export interface TokenScorer {
  run(ids: readonly number[], labels: number): Float32Array;
}

/** Everything the model finds in `text`. Longer texts are read in overlapping windows. */
export function classify(tokenizer: Tokenizer, model: TokenScorer, text: string): ModelSpan[] {
  const tokens = tokenizer.encode(text);
  const n = tokens.length;
  const tags = new Int32Array(n);
  const scores = new Float64Array(n);
  // Each token is labelled by the window it is furthest inside.
  const margins = new Int32Array(n).fill(-1);
  for (let start = 0; start < n; start += WINDOW - OVERLAP) {
    const end = Math.min(start + WINDOW, n);
    const ids = [SENTENCE_START, ...tokens.slice(start, end).map((t) => t.id), SENTENCE_END];
    const logits = model.run(ids, TAGS.length);
    for (let j = start; j < end; j++) {
      const margin = Math.min(j - start, end - 1 - j);
      if (margin <= margins[j]!) continue;
      const row = logits.subarray((j - start + 1) * TAGS.length, (j - start + 2) * TAGS.length);
      let best = 0;
      for (let c = 1; c < row.length; c++) if (row[c]! > row[best]!) best = c;
      let sum = 0;
      for (const value of row) sum += Math.exp(value - row[best]!);
      margins[j] = margin;
      tags[j] = best;
      scores[j] = 1 / sum;
    }
    if (end === n) break;
  }
  return decode(tokens, tags, scores);
}

function decode(tokens: readonly Token[], tags: Int32Array, scores: Float64Array): ModelSpan[] {
  const spans: { start: number; end: number; label: string; score: number }[] = [];
  let open = false;
  for (const [i, token] of tokens.entries()) {
    if (token.start === token.end) continue;
    const tag = TAGS[tags[i]!]!;
    if (tag === "O") {
      open = false;
      continue;
    }
    const label = tag.slice(2);
    const last = spans.at(-1);
    if (open && last && tag.startsWith("I-") && last.label === label) {
      last.end = token.end;
      last.score = Math.min(last.score, scores[i]!);
    } else {
      spans.push({ start: token.start, end: token.end, label, score: scores[i]! });
      open = true;
    }
  }
  return spans;
}
