import { describe, expect, it } from "vitest";
import { WordModel } from "../src/word-model.ts";

function modelOf(...texts: string[]): WordModel {
  const model = new WordModel();
  model.learn(texts.map((text) => ({ text, count: 3 })));
  return model;
}

describe("WordModel", () => {
  it("completes Chinese words without spaces, and the word that usually follows", () => {
    const model = modelOf("帮我检查代码", "请继续");
    expect(model.complete("帮我检")).toBe("查");
    expect(model.complete("继")).toBe("续");
    expect(model.complete("帮我检查")).toBe("代码");
    expect(model.complete("继续")).toBeNull();
  });

  it("uses the previous word to choose between candidates", () => {
    const model = modelOf("run the template", "open the terminal", "close the terminal", "blue template");
    expect(model.complete("blue te")).toBe("mplate");
  });

  it("matches regardless of case and leaves finished words alone", () => {
    const model = modelOf("please continue");
    expect(model.complete("Please Con")).toBe("tinue");
    expect(model.complete("continue")).toBeNull();
    expect(model.complete("please ")).toBeNull();
  });

  it("stays silent in commands, paths and code", () => {
    const model = modelOf("please continue");
    for (const text of ["/con", "src/con", "@con", "`con", "```\ncon", "my_con", "x1con"]) {
      expect(model.complete(text), text).toBeNull();
    }
    expect(model.complete("`x` con")).toBe("tinue");
  });

  it("does not learn keys, identifiers, commands or pasted text", () => {
    const model = modelOf("sk-abcdef123 myVariable", "/release now", `lorem ${"x ".repeat(600)}`);
    for (const text of ["abc", "myV", "rel", "lor"]) {
      expect(model.complete(text), text).toBeNull();
    }
  });
});
