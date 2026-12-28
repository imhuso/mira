import type { ComposerCompletionPrompt } from "@mira/ui-api";

/** Longer prompts are mostly pasted logs or documents, not the user's own words. */
const MAX_PROMPT_LENGTH = 1_000;
const MAX_COUNT_WEIGHT = 5;
/** A word seen after the same previous word counts this much more than one seen anywhere. */
const PAIR_WEIGHT = 8;
/** A word must be this common before it is suggested. */
const MIN_COUNT = 2;
/** Share of all continuations the best one needs. */
const MIN_SHARE = 0.3;
const MIN_NEXT_WORD_SHARE = 0.4;
const MIN_NEXT_WORD_COUNT = 3;
/** Longest Chinese or Japanese word start looked up before the caret. */
const MAX_CJK_PREFIX = 4;

const CJK = /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff]/;
const CJK_RUN_END = /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff]+$/;
const SPACED_WORD_END = /[\p{L}\p{M}']+$/u;
const WORD = /^[\p{L}\p{M}']+$/u;
const CODE_CHARACTERS = /[\\/@_=:{}[\]<>`$#\d]|\p{Ll}\p{Lu}/u;

/** Blanks code, paths, identifiers and anything with digits, which also covers most tokens and keys. */
function proseOnly(text: string): string {
  return text
    .replace(/```[\s\S]*?(?:```|$)/g, "\n")
    .replace(/`[^`\n]*`/g, "\n")
    .replace(/[^\s\u3000-\u30ff\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]+/g, (part) =>
      CODE_CHARACTERS.test(part) ? "\n" : part,
    );
}

/** Word counts and word-pair counts of the prompts the user sent. */
export class WordModel {
  private readonly segmenter = new Intl.Segmenter("zh", { granularity: "word" });
  private readonly counts = new Map<string, number>();
  private readonly pairs = new Map<string, Map<string, number>>();
  /** Lower-cased first character to words. */
  private readonly byFirst = new Map<string, Set<string>>();

  learn(prompts: readonly ComposerCompletionPrompt[]): void {
    for (const { text, count } of prompts) {
      if (text.length > MAX_PROMPT_LENGTH || text.trimStart().startsWith("/")) continue;
      const weight = Math.min(MAX_COUNT_WEIGHT, Math.max(1, count));
      let previous = "";
      for (const word of this.words(proseOnly(text))) {
        if (word) this.add(word, previous, weight);
        previous = word.toLowerCase();
      }
    }
  }

  complete(before: string): string | null {
    const line = before.slice(before.lastIndexOf("\n") + 1);
    if (line.trimStart().startsWith("/")) return null;
    // An odd number of fences or backticks means the caret is inside code.
    if (before.split("```").length % 2 === 0 || line.split("`").length % 2 === 0) return null;

    const run = CJK_RUN_END.exec(line)?.[0];
    if (run) return this.completeCjk(line, run);

    const prefix = SPACED_WORD_END.exec(line)?.[0];
    if (!prefix || prefix.length < 2 || CJK.test(prefix)) return null;
    const token = /[^\s\u3000-\u30ff\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]+$/.exec(line)?.[0];
    if (token && CODE_CHARACTERS.test(token)) return null;
    return this.completeWord(prefix, this.lastWord(line.slice(0, -prefix.length)));
  }

  /** Without spaces the start of the word is unknown, so the longest known start wins. */
  private completeCjk(line: string, run: string): string | null {
    for (let length = Math.min(MAX_CJK_PREFIX, run.length); length > 0; length--) {
      const prefix = run.slice(-length);
      const previous = this.lastWord(line.slice(0, -length));
      const suffix = this.completeWord(prefix, previous);
      if (suffix) return suffix;
      // A known whole word: suggest what follows it instead of reading its tail as a new word.
      if (length > 1 && this.counts.has(prefix)) break;
    }
    return this.nextCjkWord(this.lastWord(line));
  }

  private completeWord(prefix: string, previous: string): string | null {
    const lower = prefix.toLowerCase();
    const following = this.pairs.get(previous);
    let total = 0;
    let best = "";
    let bestScore = 0;
    for (const word of this.byFirst.get(lower[0]!) ?? []) {
      if (!word.toLowerCase().startsWith(lower)) continue;
      const count = this.counts.get(word)!;
      const score = count + PAIR_WEIGHT * (following?.get(word) ?? 0);
      // The typed text as a finished word competes too, so "test" is not pushed to "testing".
      total += score;
      if (word.length > prefix.length && count >= MIN_COUNT && score > bestScore) {
        best = word;
        bestScore = score;
      }
    }
    return best && bestScore / total >= MIN_SHARE ? best.slice(prefix.length) : null;
  }

  private nextCjkWord(previous: string): string | null {
    const following = this.pairs.get(previous);
    if (!previous || !following) return null;
    let best = "";
    let bestCount = 0;
    for (const [word, count] of following) {
      if (count > bestCount && CJK.test(word)) {
        best = word;
        bestCount = count;
      }
    }
    const share = bestCount / (this.counts.get(previous) ?? bestCount);
    return bestCount >= MIN_NEXT_WORD_COUNT && share >= MIN_NEXT_WORD_SHARE ? best : null;
  }

  private add(word: string, previous: string, weight: number): void {
    this.counts.set(word, (this.counts.get(word) ?? 0) + weight);
    const first = word[0]!.toLowerCase();
    let words = this.byFirst.get(first);
    if (!words) this.byFirst.set(first, (words = new Set()));
    words.add(word);
    if (!previous) return;
    let following = this.pairs.get(previous);
    if (!following) this.pairs.set(previous, (following = new Map()));
    following.set(word, (following.get(word) ?? 0) + weight);
  }

  private lastWord(text: string): string {
    let last = "";
    for (const word of this.words(text.slice(-40))) last = word.toLowerCase();
    return last;
  }

  /** Words in order; an empty string marks punctuation, where word pairs end. */
  private *words(text: string): Generator<string> {
    for (const { segment } of this.segmenter.segment(text)) {
      if (WORD.test(segment)) yield segment;
      else if (!/^[ \t]+$/.test(segment)) yield "";
    }
  }
}
