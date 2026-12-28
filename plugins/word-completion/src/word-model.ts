import { promptKind, proseWords, wordAtEnd } from "./prose.ts";
import { neighboursOf, slipsOf } from "./spelling.ts";
import { type WebPrior, webPrior } from "./web-prior.ts";

/*
 * A port of the `ngram` word prediction of oh-my-pi (crates/predict/src/ngram), with the same
 * constants: how likely a word is after the previous two words, from the user's own prompts,
 * backed by general English word frequencies.
 */

const PASTE_WEIGHT = 0.25;
/** Strength of the English word frequencies, in words of history. */
const WEB_STRENGTH = 10_000;
/** Discount and floor of the word-pair and word-triple counts. */
const DISCOUNT = 0.9;
const FLOOR = 2;
const TOP_WEB_WORDS = 6;
/** Times a word that is in no word list must be typed before it is suggested. */
const MIN_COUNT = 2;
const MISSPELLING_MAX_COUNT = 3;
const MISSPELLING_RATIO = 3;
const MISSPELLING_MIN_LENGTH = 5;
const LOWERCASE_PRIOR = 0.97;
const CASE_STRENGTH = 2;
/** Weight of words used earlier in the same message, fading with distance in bytes. */
const LOCAL_WEIGHT = 0.5;
const LOCAL_DECAY = 500;
const LOCAL_SAME_CONTEXT = 5;
/** Weight of words used in the last prompts. */
const RECENT_WEIGHT = 0.02;
const RECENT_PROMPTS = 20;
/** Least probability of a suggestion being right. */
const SHOW_THRESHOLD = 0.15;
/** Text before the word that is looked at. */
const CONTEXT_LIMIT = 2_000;
const MAX_GAP = 64;

const WORD_CHARACTER = /[\p{L}\p{M}']/u;
const JOINS = /^[ \t,;\-–—()"*“”‘’]*$/;
const STOPS = /^[ \t,;\-–—()"*“”‘’\n.!?:]*$/;
const WORD_OPENS_AFTER = /[ \t\n\-()"*“”‘’]$/;

const START = Symbol("start of a sentence");
/** A previous word, the start of a sentence, or undefined when code or symbols come before. */
type Previous = string | typeof START | undefined;

interface Counts {
  total: number;
  readonly words: Map<number, number>;
}

interface Candidate {
  readonly word: string;
  /** Undefined for a word seen only earlier in this message. */
  readonly id: number | undefined;
  /** How it was written nearest to the caret in this message. */
  surface?: string;
  local: number;
  recent: number;
}

interface Context {
  readonly previous: number | undefined;
  readonly pairs: Counts | undefined;
  readonly triples: Counts | undefined;
  /** Share of the English word pairs after the previous word that are known. */
  readonly covered: number | undefined;
}

/** What is known about one word, or about all words under a prefix added up. */
interface Evidence {
  count: number;
  web: number;
  webPair: number;
  pair: number;
  triple: number;
}

export class WordModel {
  private readonly web: WebPrior;
  /** Id of the sentence start; lower ids are English words, higher ones are learned words. */
  private readonly start: number;
  private readonly learned: string[] = [];
  private readonly learnedIds = new Map<string, number>();
  private readonly learnedByFirst = new Map<string, number[]>();
  private readonly count = new Map<number, number>();
  /** Times the word was typed by hand. */
  private readonly typed = new Map<number, number>();
  private readonly trusted = new Map<number, boolean>();
  private readonly pairs = new Map<number, Counts>();
  private readonly triples = new Map<string, Counts>();
  /** Spellings with other capitals than plain lower case, first letter ignored. */
  private readonly forms = new Map<number, Map<string, number>>();
  private readonly recent: number[][] = [];
  private total = 0;

  constructor(web: WebPrior = webPrior()) {
    this.web = web;
    this.start = web.words.length;
  }

  /** Learns one prompt. Call it in the order the prompts were sent. */
  learn(prompt: string): void {
    const spans = proseWords(prompt);
    if (spans.length === 0) return;
    const kind = promptKind(prompt);
    const weight = kind === "typed" ? 1 : PASTE_WEIGHT;
    const corrected = new Map<number, number>();
    const contextId = (previous: Previous) => {
      if (previous === undefined) return undefined;
      const id = previous === START ? this.start : this.intern(previous);
      return corrected.get(id) ?? id;
    };
    const words: number[] = [];
    for (const { start, end } of spans) {
      const surface = prompt.slice(start, end);
      const [second, first] = previousWords(prompt, start).map(contextId);
      const original = this.intern(surface.toLowerCase());
      const id = kind === "pasted" ? original : this.corrected(original);
      if (id !== original) corrected.set(original, id);

      add(this.count, id, weight);
      this.total += weight;
      this.addForm(id, surface, weight);
      if (first !== undefined) {
        addPair(this.pairs, first, id, weight);
        if (second !== undefined) addPair(this.triples, `${second} ${first}`, id, weight);
      }
      if (kind === "pasted") continue;
      add(this.typed, id, 1);
      if (id !== original) add(this.typed, original, 1);
      words.push(id);
    }
    if (kind === "pasted") return;
    this.recent.push(words);
    if (this.recent.length > RECENT_PROMPTS) this.recent.shift();
  }

  /** The rest of the word that ends `text`. */
  complete(text: string): string | null {
    const span = wordAtEnd(text);
    if (!span) return null;
    const typed = text.slice(span.start);
    const prefix = typed.toLowerCase();
    if (prefix.length !== typed.length) return null;
    const best = this.best(text.slice(Math.max(0, span.start - CONTEXT_LIMIT), span.start), prefix, typed);
    return best ? this.suffix(best, typed) : null;
  }

  private best(before: string, prefix: string, typed: string): Candidate | null {
    const context = this.context(before);
    const [from, to] = this.web.range(prefix);
    const candidates = new Map<string, Candidate>();
    const candidate = (word: string, id: number | undefined) => {
      let entry = candidates.get(word);
      if (!entry) candidates.set(word, (entry = { word, id, local: 0, recent: 0 }));
      return entry;
    };
    const matches = (id: number) =>
      id < this.start ? id >= from && id < to : id > this.start && this.word(id).startsWith(prefix);

    const all: Evidence = { count: 0, web: 0, webPair: 0, pair: 0, triple: 0 };
    const seen = new Set<number>();
    const followers = context.pairs ? [...context.pairs.words.keys()].filter(matches) : [];
    if (context.previous !== undefined) {
      followers.push(...this.web.followers(context.previous, from, to));
    }
    for (const id of followers) {
      if (seen.has(id)) continue;
      seen.add(id);
      candidate(this.word(id), id);
      const evidence = this.evidence(context, id);
      all.webPair += evidence.webPair;
      all.pair += evidence.pair;
      all.triple += evidence.triple;
    }
    const top: { id: number; score: number }[] = [];
    for (let id = from; id < to; id++) {
      const count = this.count.get(id) ?? 0;
      const web = this.web.count[id]! / this.web.total;
      all.count += count;
      all.web += web;
      const score = count + WEB_STRENGTH * web;
      if (top.length === TOP_WEB_WORDS && score <= top[TOP_WEB_WORDS - 1]!.score) continue;
      if (top.length === TOP_WEB_WORDS) top.pop();
      const at = top.findIndex((other) => score > other.score);
      top.splice(at < 0 ? top.length : at, 0, { id, score });
    }
    for (const { id } of top) candidate(this.word(id), id);
    for (const id of this.learnedByFirst.get(prefix[0]!) ?? []) {
      if (!matches(id)) continue;
      all.count += this.count.get(id) ?? 0;
      candidate(this.word(id), id);
    }

    let localTotal = 0;
    for (const { surface, weight } of localWords(before, prefix)) {
      localTotal += weight;
      const word = surface.toLowerCase();
      if (word === prefix) continue;
      const entry = candidate(word, this.find(word));
      entry.local += weight;
      entry.surface ??= surface;
    }
    let recentTotal = 0;
    for (const id of this.recent.flat()) {
      if (!matches(id)) continue;
      recentTotal++;
      candidate(this.word(id), id).recent++;
    }

    const form = lowerFirst(typed);
    const plain = form === prefix;
    const prior = plain ? LOWERCASE_PRIOR : 1 - LOWERCASE_PRIOR;
    let mass = prior * this.probability(context, all);
    let sum = 0;
    const scores = new Map<Candidate, number>();
    for (const entry of candidates.values()) {
      if (entry.id === undefined) continue;
      const probability = this.probability(context, this.evidence(context, entry.id));
      const share = this.formShare(entry.id, form, plain, prior);
      mass += probability * (share - prior);
      sum += probability * share;
      scores.set(entry, probability * share);
    }
    // The typed text as a finished word competes too, so "the" is not pushed to "there".
    mass = Math.max(mass, sum);
    const norm = 1 + LOCAL_WEIGHT * localTotal + RECENT_WEIGHT * recentTotal;
    let best: Candidate | null = null;
    let bestScore = SHOW_THRESHOLD;
    for (const entry of candidates.values()) {
      if (entry.word === prefix) continue;
      const own = mass > 0 ? (scores.get(entry) ?? 0) / mass : 0;
      const score = (own + LOCAL_WEIGHT * entry.local + RECENT_WEIGHT * entry.recent) / norm;
      if (score < bestScore || (best && score === bestScore)) continue;
      if (entry.id !== undefined && entry.local === 0 && !this.canSuggest(entry.id)) continue;
      best = entry;
      bestScore = score;
    }
    return best;
  }

  private context(before: string): Context {
    const [second, first] = previousWords(before, before.length).map((previous) =>
      previous === START ? this.start : previous === undefined ? undefined : this.find(previous),
    );
    return {
      previous: first,
      pairs: first === undefined ? undefined : this.pairs.get(first),
      triples:
        first === undefined || second === undefined
          ? undefined
          : this.triples.get(`${second} ${first}`),
      covered: first === undefined ? undefined : this.web.covered(first),
    };
  }

  private evidence(context: Context, id: number): Evidence {
    const english = id < this.start;
    return {
      count: this.count.get(id) ?? 0,
      web: english ? this.web.count[id]! / this.web.total : 0,
      webPair:
        english && context.previous !== undefined
          ? this.web.probabilityOf(context.previous, id)
          : 0,
      pair: Math.max(0, (context.pairs?.words.get(id) ?? 0) - DISCOUNT),
      triple: Math.max(0, (context.triples?.words.get(id) ?? 0) - DISCOUNT),
    };
  }

  private probability(context: Context, evidence: Evidence): number {
    let result = (evidence.count + WEB_STRENGTH * evidence.web) / (this.total + WEB_STRENGTH);
    if (context.covered !== undefined) {
      result = evidence.webPair + (1 - context.covered) * result;
    }
    for (const [counts, own] of [
      [context.pairs, evidence.pair],
      [context.triples, evidence.triple],
    ] as const) {
      if (!counts) continue;
      result = (own + (DISCOUNT * counts.words.size + FLOOR) * result) / (counts.total + FLOOR);
    }
    return result;
  }

  private word(id: number): string {
    return id < this.start ? this.web.words[id]! : this.learned[id - this.start - 1]!;
  }

  private find(word: string): number | undefined {
    return this.web.find(word) ?? this.learnedIds.get(word);
  }

  private intern(word: string): number {
    const known = this.find(word);
    if (known !== undefined) return known;
    const id = this.start + 1 + this.learned.length;
    this.learned.push(word);
    this.learnedIds.set(word, id);
    const siblings = this.learnedByFirst.get(word[0]!);
    if (siblings) siblings.push(id);
    else this.learnedByFirst.set(word[0]!, [id]);
    return id;
  }

  private isTrusted(id: number): boolean {
    let result = this.trusted.get(id);
    if (result === undefined) {
      result = this.web.trusted(this.word(id), id < this.start ? id : undefined);
      this.trusted.set(id, result);
    }
    return result;
  }

  private canSuggest(id: number): boolean {
    if (this.isTrusted(id)) return true;
    const typed = this.typed.get(id) ?? 0;
    if (id > this.start && typed < MIN_COUNT) return false;
    const word = this.word(id);
    if (word.length < MISSPELLING_MIN_LENGTH) return true;
    // A repeated slip of a word the user also spells right.
    const least = Math.max(3, typed / 3);
    for (const slip of slipsOf(word)) {
      const other = this.find(slip);
      if (other !== undefined && (this.typed.get(other) ?? 0) >= least && this.isTrusted(other)) {
        return false;
      }
    }
    return true;
  }

  /** The word a rare misspelling most likely stands for, or the word itself. */
  private corrected(id: number): number {
    const word = this.word(id);
    if (word.length < MISSPELLING_MIN_LENGTH || this.isTrusted(id)) return id;
    const typed = this.typed.get(id) ?? 0;
    let best = id;
    let bestTyped = 0;
    let bestWeb = 0;
    for (const neighbour of neighboursOf(word)) {
      const other = this.find(neighbour);
      if (other === undefined) continue;
      const otherTyped = this.typed.get(other) ?? 0;
      const web = other < this.start ? this.web.count[other]! : 0;
      if (otherTyped < bestTyped || (otherTyped === bestTyped && web <= bestWeb)) continue;
      const accepted =
        otherTyped > 0
          ? otherTyped >= MISSPELLING_RATIO * (typed + 1) &&
            (otherTyped >= 10 || this.isTrusted(other))
          : typed < MISSPELLING_MAX_COUNT && other < this.start && this.isTrusted(other);
      if (!accepted) continue;
      best = other;
      bestTyped = otherTyped;
      bestWeb = web;
    }
    return best;
  }

  private addForm(id: number, surface: string, weight: number): void {
    const form = lowerFirst(surface);
    if (form === this.word(id) || form.toLowerCase() !== this.word(id)) return;
    let forms = this.forms.get(id);
    if (!forms) this.forms.set(id, (forms = new Map()));
    add(forms, form, weight);
  }

  /** How often the word is written with the capitals typed so far. */
  private formShare(id: number, form: string, plain: boolean, prior: number): number {
    const count = this.count.get(id) ?? 0;
    let matching = plain ? count : 0;
    for (const [other, times] of this.forms.get(id) ?? []) {
      if (plain) matching -= times;
      if (other.startsWith(form)) matching += times;
    }
    return (matching + CASE_STRENGTH * prior) / (count + CASE_STRENGTH);
  }

  private suffix({ word, id, surface }: Candidate, typed: string): string {
    const form = lowerFirst(typed);
    let best = word.startsWith(form) ? word : "";
    if (id === undefined) {
      if (surface && lowerFirst(surface).startsWith(form)) best = surface;
    } else {
      const forms = this.forms.get(id) ?? new Map<string, number>();
      let bestCount = 0;
      if (best) {
        bestCount = this.count.get(id) ?? 0;
        for (const times of forms.values()) bestCount -= times;
      }
      for (const [other, times] of forms) {
        if (times > bestCount && other.startsWith(form)) {
          best = other;
          bestCount = times;
        }
      }
    }
    if (best) return best.slice(typed.length);
    const rest = word.slice(typed.length);
    return typed.length >= 2 && typed === typed.toUpperCase() ? rest.toUpperCase() : rest;
  }
}

function add<K>(counts: Map<K, number>, key: K, weight: number): void {
  counts.set(key, (counts.get(key) ?? 0) + weight);
}

function addPair<K>(pairs: Map<K, Counts>, key: K, id: number, weight: number): void {
  let counts = pairs.get(key);
  if (!counts) pairs.set(key, (counts = { total: 0, words: new Map() }));
  counts.total += weight;
  add(counts.words, id, weight);
}

/** A capital at the start usually comes from the sentence, not from the word. */
function lowerFirst(word: string): string {
  return word.charAt(0).toLowerCase() + word.slice(1);
}

/** The two words before `end`, the nearest one last. */
function previousWords(text: string, end: number): [Previous, Previous] {
  const first = previousWord(text, end);
  if (typeof first.word !== "string") return [undefined, first.word];
  return [previousWord(text, first.start).word, first.word];
}

function previousWord(text: string, end: number): { word: Previous; start: number } {
  let gap = end;
  while (gap > 0 && end - gap < MAX_GAP && !WORD_CHARACTER.test(text[gap - 1]!)) gap--;
  const between = text.slice(gap, end);
  if (gap === 0) return { word: START, start: 0 };
  if (!JOINS.test(between)) {
    return { word: STOPS.test(between) ? START : undefined, start: gap };
  }
  let start = gap;
  while (start > 0 && WORD_CHARACTER.test(text[start - 1]!)) start--;
  const word = text.slice(start, gap);
  const code =
    !word || (start > 0 && !WORD_OPENS_AFTER.test(text[start - 1]!)) || /[a-z][A-Z]/.test(word);
  return { word: code ? undefined : word.toLowerCase(), start };
}

/** Words of this message that start with `prefix`, weighted by how near they are. */
function* localWords(
  before: string,
  prefix: string,
): Generator<{ surface: string; weight: number }> {
  const text = before.toLowerCase();
  // Positions must match for the original spelling to be read back.
  const original = text.length === before.length ? before : text;
  const [, previous] = previousWords(text, text.length);
  for (let at = text.lastIndexOf(prefix); at >= 0; at = at > 0 ? text.lastIndexOf(prefix, at - 1) : -1) {
    if (at > 0 && WORD_CHARACTER.test(text[at - 1]!)) continue;
    let end = at + prefix.length;
    while (end < text.length && WORD_CHARACTER.test(text[end]!)) end++;
    if (/[_\d]/.test(text[end] ?? "")) continue;
    while (end > at + prefix.length && text[end - 1] === "'") end--;
    let weight = Math.exp(-Buffer.byteLength(text.slice(at)) / LOCAL_DECAY);
    if (previous !== undefined && previousWords(text, at)[1] === previous) weight *= LOCAL_SAME_CONTEXT;
    yield { surface: original.slice(at, end), weight };
  }
}
