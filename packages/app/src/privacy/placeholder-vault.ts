import { createHmac } from "node:crypto";
import type { OutboundPrivacyRestorer } from "@mira/runtime-api";

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";
const HASH_LENGTH = 8;
const MAX_VALUES = 50_000;
/** Shorter values would match all over ordinary text once remembered. */
const MIN_KNOWN_LENGTH = 8;
/** Longest `{{ KIND_hash }}` spelling held back while streaming. */
const MAX_HELD = 80;

/**
 * A placeholder as models write it back: exact, with inner spaces, another case, escaped or
 * missing braces. The hash makes an accidental match with ordinary text implausible.
 */
const PLACEHOLDER_RE =
  /(?:\\?\{){0,2}[ \t]*(?<![A-Za-z0-9_])([A-Za-z][A-Za-z0-9_]*_[A-Za-z2-7]{8})(?![A-Za-z0-9_])[ \t]*(?:\\?\}){0,2}/g;
/** A suffix that may still grow into a placeholder. */
const PARTIAL_TAIL_RE =
  /(?:(?:\\?\{){1,2}[ \t]*(?:[A-Za-z][A-Za-z0-9_]*)?[ \t]*(?:\\?\}|\\)?|(?<![A-Za-z0-9_])[A-Za-z][A-Za-z0-9_]*[ \t]*(?:\\?\}|\\)?|\\)$/;

export interface KnownValue {
  readonly value: string;
  readonly kind: string;
}

/**
 * Maps sensitive values to stable placeholders and back. Values live in memory only; the same
 * value always yields the same placeholder, so conversation prefixes stay cacheable.
 */
export class PlaceholderVault {
  /** Canonical body (`KIND_hash`) to value, least recently used first. */
  private readonly values = new Map<string, KnownValue>();

  constructor(private readonly key: Uint8Array) {}

  get size(): number {
    return this.values.size;
  }

  placeholder(kind: string, value: string): string {
    const digest = createHmac("sha256", this.key).update(`${kind}\0${value}`).digest();
    let hash = "";
    for (let i = 0; i < HASH_LENGTH; i++) hash += BASE32[digest[i]! & 31];
    const body = `${kind}_${hash}`;
    this.values.delete(body);
    this.values.set(body, { value, kind });
    if (this.values.size > MAX_VALUES) {
      this.values.delete(this.values.keys().next().value!);
    }
    return `{{${body}}}`;
  }

  /** The value behind `{{KIND_hash}}` (braces optional), while this process remembers it. */
  valueOf(ref: string): string | undefined {
    return this.values.get(ref.replace(/^\{\{|\}\}$/g, ""))?.value;
  }

  /** Remembered values long enough to be matched wherever they appear again. */
  *known(): IterableIterator<KnownValue> {
    for (const entry of this.values.values()) {
      if (entry.value.length >= MIN_KNOWN_LENGTH) yield entry;
    }
  }

  restore(text: string): string {
    if (this.values.size === 0 || !text.includes("_")) return text;
    return text.replace(PLACEHOLDER_RE, (match: string, body: string) => {
      const cut = body.length - HASH_LENGTH;
      const entry = this.values.get(body.slice(0, cut).toUpperCase() + body.slice(cut).toLowerCase());
      if (!entry) return match;
      // Without braces the surrounding blanks belong to the sentence.
      const lead = /^[ \t]*/.exec(match)![0];
      const trail = /[ \t]*$/.exec(match)![0];
      return lead + entry.value + trail;
    });
  }

  createRestorer(): OutboundPrivacyRestorer {
    let held = "";
    return {
      push: (delta) => {
        const text = held + delta;
        const tail = PARTIAL_TAIL_RE.exec(text.slice(-MAX_HELD));
        const cut = tail && this.values.size > 0 ? text.length - tail[0].length : text.length;
        held = text.slice(cut);
        return this.restore(text.slice(0, cut));
      },
      flush: () => {
        const rest = this.restore(held);
        held = "";
        return rest;
      },
    };
  }
}
