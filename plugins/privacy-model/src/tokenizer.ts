/**
 * The model's `tokenizer.json` (XLM-RoBERTa style Unigram) as Hugging Face's tokenizers library
 * runs it: special tokens, precompiled normalization, whitespace split, Metaspace, Viterbi.
 * Every token keeps the UTF-16 range of the original text it came from.
 */

export interface Token {
  readonly id: number;
  readonly start: number;
  readonly end: number;
}

interface TokenizerFile {
  readonly added_tokens: readonly {
    readonly id: number;
    readonly content: string;
    readonly special: boolean;
    readonly lstrip: boolean;
  }[];
  readonly normalizer: {
    readonly precompiled_charsmap?: string;
    readonly normalizers?: readonly { readonly precompiled_charsmap?: string }[];
  };
  readonly model: {
    readonly type: string;
    readonly unk_id: number;
    readonly vocab: readonly (readonly [string, number])[];
  };
}

/** One normalized character and the original range it stands for. */
interface Char {
  c: string;
  readonly start: number;
  readonly end: number;
}

const META = "\u2581";
const SPACE_RE = /\s/u;
const utf8 = new TextEncoder();

export class Tokenizer {
  private readonly ids = new Map<string, number>();
  private readonly scores: Float64Array;
  private readonly maxChars: number;
  private readonly unk: number;
  private readonly unkScore: number;
  private readonly special: TokenizerFile["added_tokens"];
  private readonly trie: Uint32Array;
  private readonly mapped: Uint8Array;
  private readonly decoder = new TextDecoder();
  private readonly graphemes = new Intl.Segmenter("en", { granularity: "grapheme" });

  constructor(json: string) {
    const file = JSON.parse(json) as TokenizerFile;
    if (file.model.type !== "Unigram") throw new Error(`unsupported tokenizer ${file.model.type}`);
    const { vocab } = file.model;
    this.scores = new Float64Array(vocab.length);
    let maxChars = 0;
    let least = 0;
    for (const [id, [piece, score]] of vocab.entries()) {
      if (!this.ids.has(piece)) this.ids.set(piece, id);
      this.scores[id] = score;
      least = Math.min(least, score);
      maxChars = Math.max(maxChars, piece.length);
    }
    this.maxChars = maxChars;
    this.unk = file.model.unk_id;
    this.unkScore = least - 10;
    this.special = file.added_tokens.filter((t) => t.special);
    const charsmap =
      file.normalizer.precompiled_charsmap ??
      file.normalizer.normalizers?.find((n) => n.precompiled_charsmap)?.precompiled_charsmap;
    if (!charsmap) throw new Error("tokenizer has no precompiled charsmap");
    const raw = Uint8Array.from(Buffer.from(charsmap, "base64"));
    const size = new DataView(raw.buffer).getUint32(0, true);
    this.trie = new Uint32Array(raw.buffer.slice(4, 4 + size));
    this.mapped = raw.subarray(4 + size);
  }

  /** Tokens of `text`, without the sentence start and end tokens. */
  encode(text: string): Token[] {
    const out: Token[] = [];
    let at = 0;
    while (at < text.length) {
      const next = this.nextSpecial(text, at);
      this.encodePlain(out, text.slice(at, next?.start ?? text.length), at);
      if (!next) break;
      out.push(next);
      at = next.end;
    }
    return out;
  }

  private nextSpecial(text: string, at: number): Token | undefined {
    let best: Token | undefined;
    for (const token of this.special) {
      const found = text.indexOf(token.content, at);
      if (found < 0) continue;
      const end = found + token.content.length;
      let start = found;
      if (token.lstrip) while (start > at && SPACE_RE.test(text[start - 1]!)) start--;
      if (!best || start < best.start || (start === best.start && end > best.end)) {
        best = { id: token.id, start, end };
      }
    }
    return best;
  }

  private encodePlain(out: Token[], text: string, base: number): void {
    const chars = this.normalize(text, base);
    let i = 0;
    while (i < chars.length) {
      if (SPACE_RE.test(chars[i]!.c)) {
        let end = i;
        while (end < chars.length && SPACE_RE.test(chars[end]!.c)) end++;
        // Whitespace after a digit is kept, one piece per character.
        if (i > 0 && /[0-9]/.test(chars[i - 1]!.c)) {
          for (; i < end; i++) this.encodeWord(out, [chars[i]!]);
        }
        i = end;
        continue;
      }
      const start = i;
      while (i < chars.length && !SPACE_RE.test(chars[i]!.c)) i++;
      this.encodeWord(out, chars.slice(start, i));
    }
  }

  private encodeWord(out: Token[], word: Char[]): void {
    for (const char of word) if (char.c === " ") char.c = META;
    const first = word[0]!;
    if (first.c !== META) word.unshift({ c: META, start: first.start, end: first.end });
    let start = 0;
    for (let i = 1; i <= word.length; i++) {
      if (i < word.length && word[i]!.c !== META) continue;
      this.unigram(out, word.slice(start, i));
      start = i;
    }
  }

  private normalize(text: string, base: number): Char[] {
    const out: Char[] = [];
    const add = (part: string, at: number, to: string) => {
      const origin: { start: number; end: number }[] = [];
      let offset = base + at;
      for (const c of part) {
        origin.push({ start: offset, end: offset + c.length });
        offset += c.length;
      }
      let k = 0;
      for (const c of to) out.push({ c, ...origin[Math.min(k++, origin.length - 1)]! });
    };
    for (const { segment, index } of this.graphemes.segment(text)) {
      const whole = segment.length < 6 ? utf8.encode(segment) : undefined;
      if (whole && whole.length < 6) {
        const to = this.transform(whole);
        if (to !== undefined) {
          add(segment, index, to);
          continue;
        }
      }
      let at = index;
      for (const c of segment) {
        add(c, at, this.transform(utf8.encode(c)) ?? c);
        at += c.length;
      }
    }
    return out;
  }

  /** Looks the text up in the charsmap's double array; the shortest matching prefix decides. */
  private transform(bytes: Uint8Array): string | undefined {
    const offset = (unit: number) => ((unit >>> 10) << ((unit & (1 << 9)) >>> 6)) >>> 0;
    const { trie } = this;
    let pos = offset(trie[0]!);
    for (const byte of bytes) {
      if (byte === 0) return undefined;
      pos = (pos ^ byte) >>> 0;
      const unit = trie[pos];
      if (unit === undefined || (unit & 0x800000ff) >>> 0 !== byte) return undefined;
      pos = (pos ^ offset(unit)) >>> 0;
      if (((unit >>> 8) & 1) === 1) {
        const value = trie[pos];
        if (value === undefined) return undefined;
        const start = value & 0x7fffffff;
        const end = this.mapped.indexOf(0, start);
        return this.decoder.decode(this.mapped.subarray(start, end < 0 ? undefined : end));
      }
    }
    return undefined;
  }

  /** Best split of one word; characters no piece covers become one unknown token. */
  private unigram(out: Token[], word: readonly Char[]): void {
    const n = word.length;
    const score = new Float64Array(n + 1).fill(-Infinity);
    const from = new Int32Array(n + 1);
    const ids = new Int32Array(n + 1);
    score[0] = 0;
    for (let i = 0; i < n; i++) {
      let single = false;
      let piece = "";
      for (let j = i + 1; j <= n; j++) {
        piece += word[j - 1]!.c;
        if (piece.length > this.maxChars) break;
        const id = this.ids.get(piece);
        if (id === undefined) continue;
        const total = score[i]! + this.scores[id]!;
        if (total > score[j]!) {
          score[j] = total;
          from[j] = i;
          ids[j] = id;
        }
        if (j === i + 1) single = true;
      }
      if (!single) {
        const total = score[i]! + this.unkScore;
        if (total > score[i + 1]!) {
          score[i + 1] = total;
          from[i + 1] = i;
          ids[i + 1] = this.unk;
        }
      }
    }
    const tokens: { id: number; start: number; end: number }[] = [];
    for (let end = n; end > 0; end = from[end]!) {
      const id = ids[end]!;
      const start = word[from[end]!]!.start;
      const next = tokens.at(-1);
      if (id === this.unk && next?.id === this.unk) next.start = start;
      else tokens.push({ id, start, end: word[end - 1]!.end });
    }
    for (let i = tokens.length - 1; i >= 0; i--) out.push(tokens[i]!);
  }
}
