import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  computeContentTag,
  createCoreFileToolsProvider,
  executeEditTool,
  executeGlobTool,
  executeGrepTool,
  executeReadTool,
  executeWriteTool,
  parseReadTarget,
} from "../src/tools/index.ts";

describe("WP-1 Core file tools (read, write, edit, grep, glob)", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-wp1-tools-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("parses read selectors (:50-80, :-60, multi-range, :raw)", () => {
    expect(parseReadTarget("src/a.ts:50-80")).toEqual({
      target: "src/a.ts",
      isUrl: false,
      raw: false,
      ranges: [{ start: 50, end: 80 }],
    });
    expect(parseReadTarget("src/a.ts:-60")).toEqual({
      target: "src/a.ts",
      isUrl: false,
      raw: false,
      ranges: [{ start: 1, end: 60 }],
    });
    expect(parseReadTarget("src/a.ts:5-16,960-973")).toEqual({
      target: "src/a.ts",
      isUrl: false,
      raw: false,
      ranges: [
        { start: 5, end: 16 },
        { start: 960, end: 973 },
      ],
    });
    expect(parseReadTarget("src/a.ts:raw")).toEqual({
      target: "src/a.ts",
      isUrl: false,
      raw: true,
      ranges: [],
    });
    expect(parseReadTarget("https://example.com:8080/page")).toEqual({
      target: "https://example.com:8080/page",
      isUrl: true,
      raw: false,
      ranges: [],
    });
  });

  it("reads files with [path#TAG], selectors, :raw, and directory listings", async () => {
    const lines = Array.from({ length: 100 }, (_, i) => `line-${i + 1}`);
    const content = `${lines.join("\n")}\n`;
    fs.writeFileSync(path.join(tmpDir, "demo.txt"), content, "utf8");
    fs.mkdirSync(path.join(tmpDir, "sub"));
    fs.writeFileSync(path.join(tmpDir, "sub", "child.ts"), "export const x = 1;\n", "utf8");

    const tag = computeContentTag(content);

    // Range selector :10-12
    const r1 = await executeReadTool({ path: "demo.txt:10-12" }, { cwd: tmpDir });
    expect(r1.isError).toBeFalsy();
    const t1 = r1.content[0]?.type === "text" ? r1.content[0].text : "";
    expect(t1).toContain(`[demo.txt#${tag}]`);
    expect(t1).toMatch(/^10:[a-f0-9]{2}\|line-10$/m);
    expect(t1).toMatch(/^12:[a-f0-9]{2}\|line-12$/m);
    expect(t1).not.toContain("line-13");

    // Multi-range selector :1-2,99-100
    const r2 = await executeReadTool({ path: "demo.txt:1-2,99-100" }, { cwd: tmpDir });
    const t2 = r2.content[0]?.type === "text" ? r2.content[0].text : "";
    expect(t2).toContain("|line-1");
    expect(t2).toContain("...");
    expect(t2).toContain("|line-100");

    // Raw selector :1-3:raw
    const r3 = await executeReadTool({ path: "demo.txt:1-3:raw" }, { cwd: tmpDir });
    const t3 = r3.content[0]?.type === "text" ? r3.content[0].text : "";
    expect(t3).toContain("\nline-1\nline-2\nline-3");

    // Directory listing
    const rDir = await executeReadTool({ path: "." }, { cwd: tmpDir });
    const tDir = rDir.content[0]?.type === "text" ? rDir.content[0].text : "";
    expect(tDir).toContain("sub/");
    expect(tDir).toContain("demo.txt");
  });

  it("handles large file truncation, binary files, images, and non-UTF-8 encodings", async () => {
    // 1. Large file (> 500 lines)
    const bigLines = Array.from({ length: 1200 }, (_, i) => `row ${i + 1}`);
    fs.writeFileSync(path.join(tmpDir, "big.txt"), `${bigLines.join("\n")}\n`, "utf8");
    const rBig = await executeReadTool({ path: "big.txt" }, { cwd: tmpDir });
    const tBig = rBig.content[0]?.type === "text" ? rBig.content[0].text : "";
    expect(tBig).toContain("truncated");
    expect(tBig).toContain("501-1000");

    // 2. Binary file (NUL bytes)
    fs.writeFileSync(path.join(tmpDir, "blob.bin"), Buffer.from([0x00, 0x01, 0x02, 0xff, 0x00]));
    const rBin = await executeReadTool({ path: "blob.bin" }, { cwd: tmpDir });
    const tBin = rBin.content[0]?.type === "text" ? rBin.content[0].text : "";
    expect(tBin).toContain("Binary file");

    // 3. Image file (PNG header)
    const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
    fs.writeFileSync(path.join(tmpDir, "pic.png"), pngHeader);
    const rImg = await executeReadTool({ path: "pic.png" }, { cwd: tmpDir });
    expect(rImg.content[0]?.type === "text" && rImg.content[0].text).toContain("image/png");
    expect(rImg.content[1]).toEqual({
      type: "image",
      data: pngHeader.toString("base64"),
      mimeType: "image/png",
    });

    // 4. Non-UTF-8 file (UTF-16 LE BOM)
    const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("hello utf16\n", "utf16le")]);
    fs.writeFileSync(path.join(tmpDir, "u16.txt"), utf16);
    const rU16 = await executeReadTool({ path: "u16.txt" }, { cwd: tmpDir });
    const tU16 = rU16.content[0]?.type === "text" ? rU16.content[0].text : "";
    expect(tU16).toContain("utf-16le");
    expect(tU16).toContain("hello utf16");

    // 5. Invalid UTF-8 bytes (Latin-1 fallback)
    const latin1 = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]); // "café\n" in latin1
    fs.writeFileSync(path.join(tmpDir, "latin1.txt"), latin1);
    const rLat = await executeReadTool({ path: "latin1.txt" }, { cwd: tmpDir });
    const tLat = rLat.content[0]?.type === "text" ? rLat.content[0].text : "";
    expect(tLat).toContain("latin1");
    expect(tLat).toContain("café");
  });

  it("reads http URLs and converts HTML to readable markdown text", async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(
        "<html><head><style>body{color:red}</style></head><body><h1>Hello Mira</h1><p>Visit <a href='https://example.com'>Example</a></p><script>alert(1)</script></body></html>",
      );
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    try {
      const res = await executeReadTool({ path: `http://127.0.0.1:${port}/doc` });
      expect(res.isError).toBeFalsy();
      const text = res.content[0]?.type === "text" ? res.content[0].text : "";
      expect(text).toContain("# Hello Mira");
      expect(text).toContain("[Example](https://example.com)");
      expect(text).not.toContain("alert(1)");
      expect(text).not.toContain("color:red");
    } finally {
      server.close();
    }
  });

  it("reads image/png and binary http URLs without decoding raw bytes as text", async () => {
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
    const binBytes = Buffer.from([0x00, 0x01, 0x02, 0x03, 0xff, 0xfe, 0x00]);
    const server = http.createServer((req, res) => {
      if (req.url === "/img.png") {
        res.writeHead(200, { "Content-Type": "image/png" });
        res.end(pngBytes);
        return;
      }
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      res.end(binBytes);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    try {
      const imgRes = await executeReadTool({ path: `http://127.0.0.1:${port}/img.png` });
      expect(imgRes.isError).toBeFalsy();
      expect(imgRes.content[0]?.type === "text" && imgRes.content[0].text).toContain("image/png");
      expect(imgRes.content[0]?.type === "text" && imgRes.content[0].text).not.toContain("PNG");
      expect(imgRes.content[1]).toEqual({
        type: "image",
        data: pngBytes.toString("base64"),
        mimeType: "image/png",
      });

      const binRes = await executeReadTool({ path: `http://127.0.0.1:${port}/data.bin` });
      expect(binRes.isError).toBeFalsy();
      expect(binRes.content).toHaveLength(1);
      expect(binRes.content[0]?.type === "text" && binRes.content[0].text).toContain("Binary response");
    } finally {
      server.close();
    }
  });

  it("edits files via hashline protocol and rejects stale tags", async () => {
    const writeRes = await executeWriteTool(
      { path: "src/app.ts", content: "const a = 1;\nconst b = 2;\nconst c = 3;\n" },
      { cwd: tmpDir },
    );
    expect(writeRes.isError).toBeFalsy();
    const tag = computeContentTag("const a = 1;\nconst b = 2;\nconst c = 3;\n");

    // Stale tag is rejected without modifying file
    const stale = await executeEditTool(
      {
        patch: `[src/app.ts#0000]\nPUT 2\nconst b = 20;\nEND`,
      },
      { cwd: tmpDir },
    );
    expect(stale.isError).toBe(true);
    expect(stale.content[0]?.type === "text" && stale.content[0].text).toContain("Stale content tag");
    expect(fs.readFileSync(path.join(tmpDir, "src/app.ts"), "utf8")).toContain("const b = 2;");

    // Valid tag applies PUT + CUT and returns unified diff + new tag
    const ok = await executeEditTool(
      {
        patch: `[src/app.ts#${tag}]\nPUT 2\nconst b = 42;\nEND\nCUT 3`,
      },
      { cwd: tmpDir },
    );
    expect(ok.isError).toBeFalsy();
    const okText = ok.content[0]?.type === "text" ? ok.content[0].text : "";
    expect(okText).toContain("--- a/src/app.ts");
    expect(okText).toContain("+const b = 42;");
    expect(okText).toContain("-const c = 3;");
    expect(fs.readFileSync(path.join(tmpDir, "src/app.ts"), "utf8")).toBe(
      "const a = 1;\nconst b = 42;\n",
    );
  });

  it("searches with grep (multi-path, !glob exclusion, skip/limit) and glob", async () => {
    fs.mkdirSync(path.join(tmpDir, "a"));
    fs.mkdirSync(path.join(tmpDir, "b"));
    fs.writeFileSync(path.join(tmpDir, "a", "one.ts"), "export const token = 'alpha';\n", "utf8");
    fs.writeFileSync(path.join(tmpDir, "a", "one.test.ts"), "export const token = 'test';\n", "utf8");
    fs.writeFileSync(path.join(tmpDir, "b", "two.ts"), "export const token = 'beta';\n", "utf8");

    const g1 = await executeGrepTool(
      { pattern: "token", path: "a;b", glob: "*.ts;!*.test.ts" },
      { cwd: tmpDir },
    );
    expect(g1.isError).toBeFalsy();
    const g1Text = g1.content[0]?.type === "text" ? g1.content[0].text : "";
    expect(g1Text).toContain("one.ts");
    expect(g1Text).toContain("two.ts");
    expect(g1Text).not.toContain("one.test.ts");

    const gPage = await executeGrepTool(
      { pattern: "token", path: "a;b", glob: "*.ts;!*.test.ts", limit: 1, skip: 1 },
      { cwd: tmpDir },
    );
    const gPageText = gPage.content[0]?.type === "text" ? gPage.content[0].text : "";
    expect(gPageText.split("\n").filter((l) => l.includes("token"))).toHaveLength(1);

    const gl = await executeGlobTool(
      { pattern: "**/*.ts;!**/*.test.ts" },
      { cwd: tmpDir },
    );
    expect(gl.isError).toBeFalsy();
    const glText = gl.content[0]?.type === "text" ? gl.content[0].text : "";
    expect(glText).toContain("one.ts");
    expect(glText).toContain("two.ts");
    expect(glText).not.toContain("one.test.ts");
  });

  it("exposes all 5 core file tools via CoreFileToolsProvider with toolClass", async () => {
    const provider = createCoreFileToolsProvider();
    const defs = await provider.listTools();
    expect(defs.map((d) => d.name)).toEqual(["read", "write", "edit", "grep", "glob"]);
    const readDef = defs.find((d) => d.name === "read")!;
    expect(typeof readDef.toolClass).toBe("function");
    if (typeof readDef.toolClass === "function") {
      expect(readDef.toolClass({ path: "foo.ts" })).toBe("read-only");
      expect(readDef.toolClass({ path: "https://example.com" })).toBe("network");
    }
  });

  it("caps oversized edit unified diffs in LLM content while preserving lossless details.fullOutput", async () => {
    const originalLines = Array.from(
      { length: 180 },
      (_, i) => `export const value_${i} = "original_payload_${i}_${"a".repeat(24)}";`,
    ).join("\n") + "\n";
    const updatedLines = Array.from(
      { length: 180 },
      (_, i) => `export const value_${i} = "updated_payload_${i}_${"b".repeat(24)}";`,
    ).join("\n");

    await executeWriteTool(
      { path: "src/big.ts", content: originalLines },
      { cwd: tmpDir },
    );
    const tag = computeContentTag(originalLines);

    const res = await executeEditTool(
      {
        patch: `[src/big.ts#${tag}]\nPUT 1..180\n${updatedLines}\nEND`,
      },
      { cwd: tmpDir },
    );
    expect(res.isError).toBeFalsy();
    const llmText = res.content[0]?.type === "text" ? res.content[0].text : "";
    expect(llmText).toContain("[src/big.ts#");
    expect(llmText).toContain("diff lines omitted from tool output to save context");
    expect(llmText.length).toBeLessThan(4_500);

    const details = res.details as { fullOutput?: string };
    expect(typeof details.fullOutput).toBe("string");
    expect(details.fullOutput!.length).toBeGreaterThan(10_000);
    expect(details.fullOutput).toContain("updated_payload_90_");
    expect(details.fullOutput).not.toContain("diff lines omitted from tool output to save context");
  });
});
