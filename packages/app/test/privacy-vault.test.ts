import { describe, expect, it } from "vitest";
import { PlaceholderVault } from "../src/privacy/placeholder-vault.ts";

const KEY = new Uint8Array(32).fill(7);
const VALUE_A = "consistent@example.test";
const VALUE_B = "second@example.test";

/** Restores `text` through a fresh restorer fed with `chunks` in order. */
function restoreChunks(vault: PlaceholderVault, chunks: readonly string[]): string {
  const restorer = vault.createRestorer();
  let out = "";
  for (const chunk of chunks) out += restorer.push(chunk);
  return out + restorer.flush();
}

describe("outbound placeholder restoration", () => {
  const vault = new PlaceholderVault(KEY);
  const phA = vault.placeholder("EMAIL", VALUE_A);
  const phB = vault.placeholder("EMAIL", VALUE_B);
  const text = `mail ${phA} end`;

  it("restores the same placeholder for the same value and a distinct one otherwise", () => {
    expect(phA).toMatch(/^\{\{EMAIL_[a-z2-7]{8}\}\}$/);
    expect(vault.placeholder("EMAIL", VALUE_A)).toBe(phA);
    expect(phB).not.toBe(phA);
    expect(vault.restore(text)).toBe(`mail ${VALUE_A} end`);
  });

  it("restores a placeholder split at every possible position", () => {
    for (let split = 1; split < text.length; split++) {
      expect(
        restoreChunks(vault, [text.slice(0, split), text.slice(split)]),
        `split at ${split}`,
      ).toBe(`mail ${VALUE_A} end`);
    }
  });

  it("restores a placeholder streamed one character at a time", () => {
    expect(restoreChunks(vault, [...text])).toBe(`mail ${VALUE_A} end`);
  });

  it("restores two adjacent placeholders without merging them", () => {
    const adjacent = `${phA}${phB}`;
    expect(vault.restore(adjacent)).toBe(`${VALUE_A}${VALUE_B}`);
    for (let split = 1; split < adjacent.length; split++) {
      expect(
        restoreChunks(vault, [adjacent.slice(0, split), adjacent.slice(split)]),
        `split at ${split}`,
      ).toBe(`${VALUE_A}${VALUE_B}`);
    }
  });

  it("leaves natural double-brace text and unknown placeholders untouched", () => {
    const natural = `see {{ "id": 1 }} and {{not_a_${phA.slice(2, 7)}}} plus {{UNKNOWN_zzzzzzzz}} ok`;
    for (const chunkSize of [1, 3, 7, natural.length]) {
      const chunks: string[] = [];
      for (let i = 0; i < natural.length; i += chunkSize) {
        chunks.push(natural.slice(i, i + chunkSize));
      }
      expect(restoreChunks(vault, chunks), `chunk ${chunkSize}`).toBe(natural);
    }
  });

  it("releases the raw text of a trailing half-placeholder on flush", () => {
    const restorer = vault.createRestorer();
    expect(restorer.push(`mail ${phA} `)).toBe(`mail ${VALUE_A} `);
    expect(restorer.push(phA.slice(0, 6))).toBe("");
    expect(restorer.flush()).toBe(phA.slice(0, 6));

    const trailing = `trail ${phA.slice(0, 6)}`;
    expect(
      restoreChunks(vault, ["mail ", phA.slice(0, 5), phA.slice(5), ` ${trailing}`]),
    ).toBe(`mail ${VALUE_A} ${trailing}`);
  });
});
