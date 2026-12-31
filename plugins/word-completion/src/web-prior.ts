import * as fs from "node:fs";
import { promisify } from "node:util";
import * as zlib from "node:zlib";
import dataPath from "../data/web-prior.bin.zst" with { type: "file" };

const zstdDecompressAsync = promisify(zlib.zstdDecompress);

const SENTENCE_COVERAGE = 0.6;
/** Words this frequent on the web count as real spellings even outside the dictionary. */
const TRUSTED_WEB_COUNT = 200_000;

/** English word and word-pair frequencies. A word's id is its rank in alphabetical order. */
export class WebPrior {
  readonly words: readonly string[];
  readonly count: Float32Array;
  readonly total: number;
  private readonly ids: Map<string, number>;
  private readonly inDict: Uint8Array;
  private readonly dictOnly: readonly string[];
  /** First pair row of each context word; the last context is the sentence start. */
  private readonly rows = new Map<number, { start: number; end: number; covered: number }>();
  private readonly follower: Uint32Array;
  private readonly probability: Float32Array;

  constructor(data: Buffer) {
    // A copy starts at offset 0, which the typed arrays need for alignment.
    const buffer = new Uint8Array(data).buffer;
    const header = new DataView(buffer);
    if (data.toString("latin1", 0, 4) !== "PIWP" || header.getUint32(4, true) !== 1) {
      throw new Error("Unknown word frequency data");
    }
    const [size, dictSize, contextCount, rowCount] = [8, 12, 16, 20].map((at) =>
      header.getUint32(at, true),
    ) as [number, number, number, number];
    const sentenceTotal = header.getFloat64(24, true);
    let at = 32;
    const take = (length: number) => {
      const start = at;
      at += length;
      return buffer.slice(start, at);
    };
    this.count = new Float32Array(take(size * 4));
    this.inDict = new Uint8Array(take(Math.ceil(size / 8)));
    const contexts = new Uint32Array(take(contextCount * 4));
    const lengths = new Uint32Array(take(contextCount * 4));
    this.follower = new Uint32Array(take(rowCount * 4));
    this.probability = new Float32Array(take(rowCount * 4));
    const lines = Buffer.from(buffer, at).toString("utf8").split("\n");
    this.words = lines.slice(0, size);
    this.dictOnly = lines.slice(size, size + dictSize);
    this.ids = new Map(this.words.map((word, id) => [word, id]));
    this.total = this.count.reduce((sum, count) => sum + count, 0);

    let row = 0;
    for (let i = 0; i < contextCount; i++) {
      const context = contexts[i]!;
      const start = row;
      const total = context === size ? sentenceTotal / SENTENCE_COVERAGE : this.count[context]!;
      let id = 0;
      let covered = 0;
      for (const end = start + lengths[i]!; row < end; row++) {
        id += this.follower[row]!;
        this.follower[row] = id;
        this.probability[row]! /= total;
        covered += this.probability[row]!;
      }
      this.rows.set(context, { start, end: row, covered: Math.min(1, covered) });
    }
  }

  find(word: string): number | undefined {
    return this.ids.get(word);
  }

  /** Ids `[from, to)` of the words starting with `prefix`. */
  range(prefix: string): readonly [number, number] {
    const from = lowerBound(this.words.length, (i) => this.words[i]! < prefix);
    const to = lowerBound(
      this.words.length,
      (i) => this.words[i]! < prefix || this.words[i]!.startsWith(prefix),
    );
    return [from, to];
  }

  /** Whether a word is a real spelling. `id` is undefined for a word without a frequency. */
  trusted(word: string, id: number | undefined): boolean {
    if (id !== undefined) {
      return ((this.inDict[id >> 3]! >> (id & 7)) & 1) === 1 || this.count[id]! >= TRUSTED_WEB_COUNT;
    }
    return this.dictOnly[lowerBound(this.dictOnly.length, (i) => this.dictOnly[i]! < word)] === word;
  }

  /** Share of all pairs starting with `context` that are known. */
  covered(context: number): number | undefined {
    return this.rows.get(context)?.covered;
  }

  probabilityOf(context: number, id: number): number {
    const rows = this.rows.get(context);
    if (!rows) return 0;
    const row = this.lowerRow(rows, id);
    return row < rows.end && this.follower[row] === id ? this.probability[row]! : 0;
  }

  /** Words with an id in `[from, to)` seen after `context`. */
  *followers(context: number, from: number, to: number): Generator<number> {
    const rows = this.rows.get(context);
    if (!rows) return;
    for (let row = this.lowerRow(rows, from); row < rows.end && this.follower[row]! < to; row++) {
      yield this.follower[row]!;
    }
  }

  private lowerRow(rows: { start: number; end: number }, id: number): number {
    const { start, end } = rows;
    return start + lowerBound(end - start, (i) => this.follower[start + i]! < id);
  }
}

/** First index in `[0, length)` where `before` is false. */
function lowerBound(length: number, before: (index: number) => boolean): number {
  let low = 0;
  let high = length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (before(middle)) low = middle + 1;
    else high = middle;
  }
  return low;
}

let loaded: WebPrior | undefined;
let loading: Promise<WebPrior> | undefined;

export function webPrior(): WebPrior {
  loaded ??= new WebPrior(zlib.zstdDecompressSync(fs.readFileSync(dataPath)));
  return loaded;
}

export function loadWebPrior(): Promise<WebPrior> {
  if (loaded) return Promise.resolve(loaded);
  loading ??= fs.promises
    .readFile(dataPath)
    .then((compressed) => zstdDecompressAsync(compressed))
    .then((decompressed) => {
      loaded ??= new WebPrior(decompressed);
      return loaded;
    })
    .catch((err) => {
      loading = undefined;
      throw err;
    });
  return loading;
}
