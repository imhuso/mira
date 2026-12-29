import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readOtherToolPrompts } from "../src/other-tools.ts";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-other-tools-"));
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("readOtherToolPrompts", () => {
  it("reads both formats and leaves out commands, credentials, placeholders and broken lines", () => {
    const claude = path.join(dir, "claude.jsonl");
    const codex = path.join(dir, "codex.jsonl");
    fs.writeFileSync(
      claude,
      [
        JSON.stringify({ display: "帮我检查下 [Pasted text #1 +20 lines]" }),
        JSON.stringify({ display: "/clear" }),
        JSON.stringify({ display: "use password: hunter to log in" }),
        "null",
        '{"display":"cut o',
      ].join("\n"),
    );
    fs.writeFileSync(codex, `${JSON.stringify({ text: "run the tests" })}\n`);
    expect(readOtherToolPrompts([claude, path.join(dir, "missing.jsonl"), codex])).toEqual([
      "帮我检查下",
      "run the tests",
    ]);
  });
});
