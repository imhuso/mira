const LETTERS = [..."abcdefghijklmnopqrstuvwxyz"];

/** Swapped neighbours and doubled or undoubled inner letters: almost always typing mistakes. */
export function* slipsOf(word: string): Generator<string> {
  for (let i = 0; i < word.length - 1; i++) {
    const a = word[i]!;
    const b = word[i + 1]!;
    if (a !== b && a !== "'" && b !== "'") yield word.slice(0, i) + b + a + word.slice(i + 2);
    if (a === b && i > 0 && i + 2 < word.length) yield word.slice(0, i) + word.slice(i + 1);
  }
  for (let i = 1; i < word.length - 1; i++) {
    if (word[i] !== "'") yield word.slice(0, i + 1) + word.slice(i);
  }
}

/** Words one edit away, leaving out edits that usually make a different word (first or last letter). */
export function* neighboursOf(word: string): Generator<string> {
  for (let i = 0; i < word.length - 1; i++) {
    const a = word[i]!;
    const b = word[i + 1]!;
    if (i > 0 && a !== "'") yield word.slice(0, i) + word.slice(i + 1);
    if (a !== b && a !== "'" && b !== "'") yield word.slice(0, i) + b + a + word.slice(i + 2);
  }
  // Only words written in Latin letters can miss one.
  if (!/[a-z]/.test(word)) return;
  for (let i = 1; i < word.length; i++) {
    for (const letter of LETTERS) {
      yield word.slice(0, i) + letter + word.slice(i);
      if (i < word.length - 1 && word[i] !== "'" && word[i] !== letter) {
        yield word.slice(0, i) + letter + word.slice(i + 1);
      }
    }
  }
}
