import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createWordCompletionProvider } from "../src/index.ts";
import { readOtherToolPrompts, readOtherToolPromptsAsync } from "../src/other-tools.ts";
import { webPrior } from "../src/web-prior.ts";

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

  it("readOtherToolPromptsAsync enforces line caps and reads tail of large files", async () => {
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "history.jsonl");
    const lines = Array.from({ length: 20 }, (_, i) =>
      JSON.stringify({ display: `prompt number ${i}` }),
    );
    fs.writeFileSync(file, `${lines.join("\n")}\n`, "utf8");
    const capped = await readOtherToolPromptsAsync([file], { maxLinesPerFile: 3 });
    expect(capped).toEqual(["prompt number 18", "prompt number 19"]);
  });
});

describe("createWordCompletionProvider", () => {
  it("loads WebPrior asynchronously without blocking, then serves completions synchronously", async () => {
    let resolvePrior!: () => void;
    const gate = new Promise<void>((resolve) => {
      resolvePrior = resolve;
    });
    const handle = createWordCompletionProvider(false, {
      loadPrior: async () => {
        await gate;
        return webPrior();
      },
    });
    const pending = handle.provider.complete("th");
    expect(pending).toBeInstanceOf(Promise);
    resolvePrior();
    expect(await pending).toBe("e");
    // Once loaded, subsequent completions return synchronously.
    expect(handle.provider.complete("th")).toBe("e");
    handle.dispose();
  });
});
