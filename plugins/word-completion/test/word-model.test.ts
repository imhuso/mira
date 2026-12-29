import { beforeAll, describe, expect, it } from "vitest";
import { proseWords } from "../src/prose.ts";
import { WordModel } from "../src/word-model.ts";

function modelOf(...prompts: (readonly [text: string, times: number])[]): WordModel {
  const model = new WordModel();
  for (const [text, times] of prompts) for (let i = 0; i < times; i++) model.learn(text);
  return model;
}

describe("WordModel", () => {
  // Loads the word frequencies once, so the first test does not pay for it.
  beforeAll(() => void new WordModel());

  it("knows common English before learning anything, and leaves finished words alone", () => {
    const model = modelOf();
    expect(model.complete("th")).toBe("e");
    expect(model.complete("the")).toBeNull();
    expect(model.complete("the ")).toBeNull();
  });

  it("completes a single letter from the words before it", () => {
    const model = modelOf(
      ["can you help me figure out why the build fails", 3],
      ["I need to figure out the release notes", 2],
    );
    expect(model.complete("Can you help me figure o")).toBe("ut");
    expect(model.complete("I")).toBeNull();
  });

  it("keeps the same word while the user types through it", () => {
    const model = modelOf(
      ["can you refactor the parser module", 20],
      ["the refactoring went well overall", 8],
    );
    expect(model.complete("can you re")).toBe("factor");
    expect(model.complete("can you ref")).toBe("actor");
    expect(model.complete("can you refa")).toBe("ctor");
  });

  it("completes the rest of a Chinese phrase", () => {
    const model = modelOf(["继续，然后帮我检查一下", 2]);
    expect(model.complete("继")).toBe("续");
    expect(model.complete("继续，然后帮我检")).toBe("查一下");
  });

  it("does not suggest a word typed only once, unless it is in this message", () => {
    const text = "please check the zqorbit value";
    expect(modelOf([text, 1]).complete("the zq")).toBeNull();
    expect(modelOf([text, 2]).complete("the zq")).toBe("orbit");
    expect(modelOf().complete("Rename Zqorbit first, then test zq")).toBe("orbit");
  });

  it("does not learn a misspelling", () => {
    const model = modelOf(["please check the iterastion count", 1]);
    expect(model.complete("check the iterast")).not.toBe("ion");
  });

  it("writes words with the capitals the user uses", () => {
    const model = modelOf(["log in with OAuth and open the PRs page", 4]);
    expect(model.complete("log in with OA")).toBe("uth");
    expect(model.complete("log in with oa")).toBe("uth");
    expect(model.complete("open the PR")).toBe("s");
  });

  it("stays silent in commands, paths and code", () => {
    const model = modelOf(["please continue with the release", 5]);
    expect(model.complete("please con")).toBe("tinue");
    for (const text of [
      "/con",
      "! con",
      "$ con",
      "src/con",
      "@con",
      "x1con",
      "my_con",
      "please `con",
      "```\nplease con",
      "<b>please con</b> <i>x</i> <con",
    ]) {
      expect(model.complete(text), text).toBeNull();
    }
    expect(model.complete("```\ncode\n```\nplease con")).toBe("tinue");
  });
});

describe("proseWords", () => {
  it("skips code, markup, identifiers and commands", () => {
    const words = (text: string) => proseWords(text).map(({ start, end }) => text.slice(start, end));
    expect(
      words("fix the `parse_args` call\n```rust\nlet value = 1;\n```\nthen <b>bold</b> it camelCase foo_bar v2 ok"),
    ).toEqual(["fix", "the", "call", "then", "it", "ok"]);
    expect(words("<div><div>a</div>b</div> after")).toEqual(["after"]);
    expect(words("/release now")).toEqual([]);
  });
});
