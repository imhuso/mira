import { describe, expect, it } from "vitest";
import {
  completionContext,
  needsTrailingSpace,
  remainingSuffix,
  replacesAddedSpace,
} from "../src/lib/word-completion.ts";

describe("word completion in the composer", () => {
  it("applies only right after a letter at the end of a line", () => {
    expect(completionContext("please con", 10)).toBe("please con");
    expect(completionContext("con\nnext", 3)).toBe("con");
    expect(completionContext("帮我检", 3)).toBe("帮我检");
    expect(completionContext("please con", 8)).toBeNull();
    expect(completionContext("please ", 7)).toBeNull();
    expect(completionContext("", 0)).toBeNull();
  });

  it("shrinks while the user types through it and disappears on a different letter", () => {
    const shown = { before: "con", suffix: "tinue" };
    expect(remainingSuffix(shown, "con")).toBe("tinue");
    expect(remainingSuffix(shown, "conTi")).toBe("nue");
    expect(remainingSuffix(shown, "conf")).toBeNull();
    expect(remainingSuffix(shown, "continue")).toBeNull();
    expect(remainingSuffix(shown, "co")).toBeNull();
    expect(remainingSuffix(shown, null)).toBeNull();
  });

  it("adds a space only for languages that use them", () => {
    expect(needsTrailingSpace("tinue")).toBe(true);
    expect(needsTrailingSpace("查")).toBe(false);
  });

  it("lets a space or closing punctuation take the place of the added space", () => {
    for (const key of [" ", ",", ".", "!", ")", "-"]) expect(replacesAddedSpace(key), key).toBe(true);
    for (const key of ["a", "(", '"', "Enter", "Backspace"]) {
      expect(replacesAddedSpace(key), key).toBe(false);
    }
  });
});
