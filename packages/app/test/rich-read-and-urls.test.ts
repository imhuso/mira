import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel } from "@mira/kernel";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  executeReadTool,
  INTERNAL_URL_HANDLER_POINT,
  registerCoreBashTool,
  type InternalUrlHandler,
} from "../src/tools/index.ts";

describe("Rich read formats & internal URLs", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-rich-read-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("reads SQLite databases, archives (zip/tar), DOCX, and PDF files", async () => {
    // 1. SQLite
    const dbPath = path.join(tmpDir, "demo.sqlite");
    execFileSync("sqlite3", [
      dbPath,
      "CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT); INSERT INTO notes (body) VALUES ('hello sqlite');",
    ]);
    const rSql = await executeReadTool({ path: "demo.sqlite" }, { cwd: tmpDir });
    expect(rSql.isError).toBeFalsy();
    expect(rSql.content[0]?.type === "text" && rSql.content[0].text).toContain("notes");

    const rQuery = await executeReadTool(
      { path: "demo.sqlite", query: "SELECT body FROM notes;" },
      { cwd: tmpDir },
    );
    expect(rQuery.isError).toBeFalsy();
    expect(rQuery.content[0]?.type === "text" && rQuery.content[0].text).toContain("hello sqlite");

    // 2. ZIP archive & inner file
    fs.writeFileSync(path.join(tmpDir, "hello.txt"), "inside zip\n");
    execFileSync("zip", ["-q", "bundle.zip", "hello.txt"], { cwd: tmpDir });
    const rZip = await executeReadTool({ path: "bundle.zip" }, { cwd: tmpDir });
    expect(rZip.isError).toBeFalsy();
    expect(rZip.content[0]?.type === "text" && rZip.content[0].text).toContain("hello.txt");

    const rZipInner = await executeReadTool(
      { path: "bundle.zip!/hello.txt" },
      { cwd: tmpDir },
    );
    expect(rZipInner.isError).toBeFalsy();
    expect(rZipInner.content[0]?.type === "text" && rZipInner.content[0].text).toContain("inside zip");

    // 3. DOCX (minimal OOXML zip with word/document.xml)
    fs.mkdirSync(path.join(tmpDir, "word"));
    fs.writeFileSync(
      path.join(tmpDir, "word", "document.xml"),
      "<w:document><w:body><w:p><w:r><w:t>Hello DOCX World</w:t></w:r></w:p></w:body></w:document>",
    );
    execFileSync("zip", ["-q", "sample.docx", "word/document.xml"], { cwd: tmpDir });
    const rDocx = await executeReadTool({ path: "sample.docx" }, { cwd: tmpDir });
    expect(rDocx.isError).toBeFalsy();
    expect(rDocx.content[0]?.type === "text" && rDocx.content[0].text).toContain("Hello DOCX World");

    // 4. Minimal PDF text stream
    const minimalPdf = "%PDF-1.4\n1 0 obj\n<<>>\nstream\nBT (Hello PDF Text) Tj ET\nendstream\nendobj\n%%EOF\n";
    fs.writeFileSync(path.join(tmpDir, "sample.pdf"), minimalPdf, "latin1");
    const rPdf = await executeReadTool({ path: "sample.pdf" }, { cwd: tmpDir });
    expect(rPdf.isError).toBeFalsy();
    expect(rPdf.content[0]?.type === "text" && rPdf.content[0].text).toContain("Hello PDF Text");
  });

  it("resolves local://, git://, proc://, agent://, and plugin internal URLs", async () => {
    const kernel = createKernel();
    registerCoreBashTool(kernel);

    // local://
    fs.writeFileSync(path.join(tmpDir, "readme.txt"), "local url content\n");
    const rLocal = await executeReadTool({ path: "local://readme.txt" }, { cwd: tmpDir }, kernel);
    expect(rLocal.isError).toBeFalsy();
    expect(rLocal.content[0]?.type === "text" && rLocal.content[0].text).toContain("local url content");

    // git:// on mira repo
    const rGit = await executeReadTool({ path: "git://status" }, { cwd: process.cwd() }, kernel);
    expect(rGit.isError).toBeFalsy();
    // git://show with a line range slices the blob instead of passing `:1-2` to git.
    const rShow = await executeReadTool(
      { path: "git://show/HEAD:package.json:2-3" },
      { cwd: process.cwd() },
      kernel,
    );
    expect(rShow.isError).toBeFalsy();
    const showText = rShow.content[0]?.type === "text" ? rShow.content[0].text : "";
    expect(showText).toMatch(/^\[git:\/\/show\/HEAD:package\.json#\w+\] \(\d+ lines\)/);
    expect(showText.split("\n").slice(1).map((l) => l.split(":")[0])).toEqual(["2", "3"]);

    // proc://list & agent://list
    const rProc = await executeReadTool({ path: "proc://list" }, { cwd: tmpDir }, kernel);
    expect(rProc.isError).toBeFalsy();
    const rAgent = await executeReadTool({ path: "agent://list" }, { cwd: tmpDir }, kernel);
    expect(rAgent.isError).toBeFalsy();

    // Custom plugin scheme (pr://)
    const prHandler: InternalUrlHandler = {
      scheme: "pr",
      read(url) {
        return { content: [{ type: "text", text: `PR details for ${url}` }] };
      },
    };
    kernel.contributions.add(INTERNAL_URL_HANDLER_POINT, prHandler, "test-plugin");
    const rPr = await executeReadTool({ path: "pr://123" }, { cwd: tmpDir }, kernel);
    expect(rPr.isError).toBeFalsy();
    expect(rPr.content[0]?.type === "text" && rPr.content[0].text).toContain("PR details for pr://123");

    await kernel.dispose();
  });
});
