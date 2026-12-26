import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel, type Kernel } from "@mira/kernel";
import type {
  AgentRuntime,
  RuntimeEvent,
  RuntimeSession,
  RuntimeSessionTool,
  SessionOptions,
} from "@mira/runtime-api";
import {
  TOOL_READ_INSPECTOR_POINT,
  TOOL_URL_SCHEME_POINT,
  TOOL_WRITE_PROCESSOR_POINT,
  type ReadFormatInspector,
  type VirtualUrlSchemeHandler,
} from "@mira/tool-api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MiraConfigStore } from "../src/mira-config.ts";
import { ModelService } from "../src/model-service.ts";
import { CoreRpcRouter } from "../src/rpc-router.ts";
import { SessionService } from "../src/session-service.ts";
import { registerCoreFileTools } from "../src/tools/index.ts";
import {
  BrowserToolManager,
  findLocalChromiumBinary,
} from "../src/tools/browser-tool.ts";
import { formatBashInlineOutput } from "../src/tools/bash-tool.ts";
import {
  DEFAULT_WRITE_PROCESSOR_TIMEOUT_MS,
  setWriteProcessorTimeoutBypassForTest,
} from "../src/tools/file-pipeline.ts";
import {
  computeContentTag,
  computeLineHash,
  createCoreFileToolsProvider,
  defaultOutputSpillStore,
  defaultSessionFileLedger,
  defaultWorkspaceFileIndex,
  executeEditTool,
  executeGrepTool,
  executeReadTool,
  executeWriteTool,
  listEffectiveReadInspectors,
  listRegisteredUrlSchemes,
  resolveEditMode,
} from "../src/tools/index.ts";
import {
  executeLspTool,
  LspWorkspaceService,
  registerCoreLspTool,
} from "../src/tools/lsp-tool.ts";

describe("Core Tools v2 (WP-0 .. WP-5)", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-tools-v2-"));
    defaultWorkspaceFileIndex.clear();
    defaultSessionFileLedger.clear();
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    defaultWorkspaceFileIndex.clear();
    defaultSessionFileLedger.clear();
  });

  it("adapts edit tool schema variant by model family and modelOverrides (WP-0 / WP-1)", async () => {
    expect(resolveEditMode({ provider: "anthropic", id: "claude-sonnet-4-5" })).toBe(
      "hashline",
    );
    expect(resolveEditMode({ provider: "magpie", id: "devin/swe-2-1" })).toBe(
      "hashline",
    );
    expect(resolveEditMode({ provider: "deepseek", id: "deepseek-chat" })).toBe(
      "replace",
    );
    expect(resolveEditMode({ provider: "moonshot", id: "kimi-k2" })).toBe(
      "replace",
    );
    expect(resolveEditMode({ provider: "zhipu", id: "glm-5" })).toBe("replace");
    expect(resolveEditMode({ provider: "alibaba", id: "qwen-coder" })).toBe(
      "replace",
    );
    expect(
      resolveEditMode(
        { provider: "deepseek", id: "deepseek-r2" },
        { modelOverrides: { "deepseek-r2": "hashline" } },
      ),
    ).toBe("hashline");

    const kernel = createKernel();
    const provider = createCoreFileToolsProvider(kernel);

    const claudeDefs = await provider.listTools({
      cwd: tmpDir,
      model: { provider: "anthropic", id: "claude-sonnet-4-5" },
    });
    expect(claudeDefs.find((d) => d.name === "edit")?.variant).toBe("hashline");

    const deepseekDefs = await provider.listTools({
      cwd: tmpDir,
      model: { provider: "deepseek", id: "deepseek-chat" },
    });
    const deepseekEdit = deepseekDefs.find((d) => d.name === "edit")!;
    expect(deepseekEdit.variant).toBe("replace");
    expect(deepseekEdit.inputSchema.properties).toHaveProperty("old_string");
  });

  it("supports Compact Hashline v2: PUT N.=M:, gap <N / >N / >$, named @reg cut/paste, MV, REM, and accidental prefix stripping (WP-1)", async () => {
    const srcContent = [
      "import { a } from './a';",
      "export function alpha() {",
      "  return 1;",
      "}",
      "export function helperToMove() {",
      "  return 'moved';",
      "}",
      "",
    ].join("\n");
    const dstContent = ["export const header = true;", ""].join("\n");

    fs.mkdirSync(path.join(tmpDir, "src"), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, "src/alpha.ts"), srcContent, "utf8");
    fs.writeFileSync(path.join(tmpDir, "src/dest.ts"), dstContent, "utf8");
    fs.writeFileSync(path.join(tmpDir, "src/obsolete.ts"), "old\n", "utf8");

    const srcTag = computeContentTag(srcContent);
    const dstTag = computeContentTag(dstContent);
    const obsTag = computeContentTag("old\n");

    // Multi-file patch: cut `helperToMove` from alpha.ts into `@fn`, replace `return 1;` (even with accidental `3:xx|` prefix!),
    // paste `@fn` at EOF (`>$`) of dest.ts and rename dest.ts -> helpers.ts, plus delete obsolete.ts via `REM`
    const patch = [
      "*** Begin Patch",
      `[src/alpha.ts#${srcTag}]`,
      "PUT <2:",
      "+// alpha doc",
      "PUT 3.=3:",
      "+3:ab|  return 42;",
      "CUT 5.=7 @fn",
      `[src/dest.ts#${dstTag}]`,
      "PUT >$ @fn",
      "MV src/helpers.ts",
      `[src/obsolete.ts#${obsTag}]`,
      "REM",
      "*** End Patch",
    ].join("\n");

    const res = await executeEditTool({ patch }, { cwd: tmpDir });
    expect(res.isError).toBeFalsy();

    const updatedAlpha = fs.readFileSync(
      path.join(tmpDir, "src/alpha.ts"),
      "utf8",
    );
    expect(updatedAlpha).toBe(
      [
        "import { a } from './a';",
        "// alpha doc",
        "export function alpha() {",
        "  return 42;",
        "}",
        "",
      ].join("\n"),
    );

    expect(fs.existsSync(path.join(tmpDir, "src/dest.ts"))).toBe(false);
    const movedHelpers = fs.readFileSync(
      path.join(tmpDir, "src/helpers.ts"),
      "utf8",
    );
    expect(movedHelpers).toBe(
      [
        "export const header = true;",
        "export function helperToMove() {",
        "  return 'moved';",
        "}",
        "",
      ].join("\n"),
    );
    expect(fs.existsSync(path.join(tmpDir, "src/obsolete.ts"))).toBe(false);
  });

  it("relocates shifted hashline anchors within bounded window when unique hashes match (WP-1)", async () => {
    const lines = [
      "// header 1",
      "// header 2",
      "// header 3",
      "const target = 'before';",
      "export default target;",
      "",
    ];
    const content = lines.join("\n");
    fs.writeFileSync(path.join(tmpDir, "reloc.ts"), content, "utf8");
    const tag = computeContentTag(content);
    const line4Hash = computeLineHash("const target = 'before';");

    // Model passes off-by-2 line number `2:${line4Hash}` instead of `4:${line4Hash}`, but unique hash matches line 4
    const res = await executeEditTool(
      {
        patch: `[reloc.ts#${tag}]\nPUT 2:${line4Hash}.=2:${line4Hash}:\n+const target = 'after';`,
      },
      { cwd: tmpDir },
    );
    expect(res.isError).toBeFalsy();
    expect(fs.readFileSync(path.join(tmpDir, "reloc.ts"), "utf8")).toContain(
      "const target = 'after';",
    );
    const outText = res.content[0]?.type === "text" ? res.content[0].text : "";
    expect(outText).toContain("Relocated");
  });

  it("supports replace mode with indentation auto-alignment, unique suffix resolution, and unified diff patches (WP-1)", async () => {
    fs.mkdirSync(path.join(tmpDir, "packages/svc/src"), { recursive: true });
    const initial = [
      "export class Calc {",
      "    compute(x: number) {",
      "        const doubled = x * 2;",
      "        return doubled;",
      "    }",
      "}",
      "",
    ].join("\n");
    fs.writeFileSync(
      path.join(tmpDir, "packages/svc/src/calc.ts"),
      initial,
      "utf8",
    );

    // Pass suffix path `src/calc.ts` and 2-space indented `old_string`/`new_string` against 4-space indented file!
    const repRes = await executeEditTool(
      {
        path: "src/calc.ts",
        old_string: "  compute(x: number) {\n    const doubled = x * 2;\n    return doubled;\n  }",
        new_string:
          "  compute(x: number) {\n    const tripled = x * 3;\n    return tripled;\n  }",
      },
      { cwd: tmpDir },
    );
    expect(repRes.isError).toBeFalsy();
    const afterRep = fs.readFileSync(
      path.join(tmpDir, "packages/svc/src/calc.ts"),
      "utf8",
    );
    // Preserves 4-space outer indent and relative inner indent!
    expect(afterRep).toContain("    compute(x: number) {\n      const tripled = x * 3;");

    // Apply unified diff via `patch`
    const uDiff = [
      "--- a/packages/svc/src/calc.ts",
      "+++ b/packages/svc/src/calc.ts",
      "@@ -1,3 +1,4 @@",
      " export class Calc {",
      "+    readonly version = 2;",
      "     compute(x: number) {",
    ].join("\n");
    const diffRes = await executeEditTool({ patch: uDiff }, { cwd: tmpDir });
    expect(diffRes.isError).toBeFalsy();
    expect(
      fs.readFileSync(path.join(tmpDir, "packages/svc/src/calc.ts"), "utf8"),
    ).toContain("readonly version = 2;");
  });

  it("supports read :outline, ;-batch reads, repeat-read deduplication, .ipynb inspector, and grep -> direct edit ledger sync (WP-2)", async () => {
    fs.mkdirSync(path.join(tmpDir, "nested/mod"), { recursive: true });
    const tsLines = [
      "export interface User {",
      "  readonly id: string;",
      "}",
      "",
      "export class UserService {",
      "  findUser(id: string): User {",
      "    return { id };",
      "  }",
      "}",
      ...Array.from({ length: 45 }, (_, i) => `export const c${i} = ${i};`),
      "",
    ];
    fs.writeFileSync(
      path.join(tmpDir, "nested/mod/user-service.ts"),
      tsLines.join("\n"),
      "utf8",
    );

    // 1. Suffix resolution + `:outline`
    const outlineRes = await executeReadTool(
      { path: "mod/user-service.ts:outline" },
      { cwd: tmpDir },
    );
    expect(outlineRes.isError).toBeFalsy();
    const outlineText =
      outlineRes.content[0]?.type === "text" ? outlineRes.content[0].text : "";
    expect(outlineText).toContain("outline)");
    expect(outlineText).toContain("1-3: export interface User");
    expect(outlineText).toContain("5-9: export class UserService");
    expect(outlineText).toContain("6-8: findUser(id: string): User");

    // 2. Repeat full-file read in same session is deduplicated cleanly
    const ctx = { cwd: tmpDir, metadata: { sessionId: "sess-dedupe-1" } };
    const firstFull = await executeReadTool(
      { path: "nested/mod/user-service.ts" },
      ctx,
    );
    expect(
      firstFull.content[0]?.type === "text" && firstFull.content[0].text,
    ).toContain("export const c40 = 40;");

    const secondFull = await executeReadTool(
      { path: "nested/mod/user-service.ts" },
      ctx,
    );
    const secondText =
      secondFull.content[0]?.type === "text" ? secondFull.content[0].text : "";
    expect(secondText).toContain("unchanged since earlier read");

    // 3. `.ipynb` rich format inspector + `;` batch read
    const nb = {
      cells: [
        {
          cell_type: "code",
          execution_count: 1,
          source: ["x = 21 * 2\n", "print(x)"],
          outputs: [{ output_type: "stream", text: ["42\n"] }],
        },
      ],
    };
    fs.writeFileSync(
      path.join(tmpDir, "demo.ipynb"),
      JSON.stringify(nb),
      "utf8",
    );
    const batchRes = await executeReadTool(
      { path: "demo.ipynb;nested/mod/user-service.ts:1-3" },
      { cwd: tmpDir },
    );
    const batchText =
      batchRes.content[0]?.type === "text" ? batchRes.content[0].text : "";
    expect(batchText).toContain("(notebook, 1 cells)");
    expect(batchText).toContain("print(x)");
    expect(batchText).toContain("export interface User");

    // 4. `grep` emits `[path#TAG]` + `line:hash|content` AND records seen lines for `edit`
    const grepSess = { cwd: tmpDir, metadata: { sessionId: "sess-grep-edit" } };
    const grepRes = await executeGrepTool(
      { pattern: "findUser", path: "nested" },
      grepSess,
    );
    const grepText =
      grepRes.content[0]?.type === "text" ? grepRes.content[0].text : "";
    const headerMatch = /^\[(nested\/mod\/user-service\.ts)#([0-9A-F]{4})\]$/m.exec(
      grepText,
    );
    expect(headerMatch).not.toBeNull();
    expect(grepText).toMatch(/^6:[a-f0-9]{2}\|\s+findUser/m);

    // Seen line 6 is recorded in ledger!
    const ledgerEntry = defaultSessionFileLedger.getEntry(
      "sess-grep-edit",
      path.join(tmpDir, "nested/mod/user-service.ts"),
    );
    expect(ledgerEntry?.seenRanges).toEqual([{ start: 6, end: 6 }]);
  });

  it("supports pluggable tool.url.scheme, tool.read.inspector, tool.write.processor, and proc://spill grep/read (WP-0 / WP-2 / WP-4)", async () => {
    const kernel = createKernel();

    const memoScheme: VirtualUrlSchemeHandler = {
      scheme: "memo",
      description: "In-memory test scheme",
      read: (url: string) => ({
        content: [{ type: "text", text: `Memo content for ${url}` }],
      }),
    };
    kernel.contributions.add(TOOL_URL_SCHEME_POINT, memoScheme, "test-plugin");

    const parquetInspector: ReadFormatInspector = {
      id: "test.parquet",
      label: "Mock Parquet",
      extensions: [".parquet"],
      inspect: (inp) => ({
        content: [{ type: "text", text: `[${inp.displayPath}] (mock-parquet rows=10)` }],
      }),
    };
    kernel.contributions.add(
      TOOL_READ_INSPECTOR_POINT,
      parquetInspector,
      "test-plugin",
    );

    kernel.contributions.add(
      TOOL_WRITE_PROCESSOR_POINT,
      {
        id: "test.lint",
        label: "Mock Lint",
        process: () => ({
          notes: ["Formatter hint: trailing semicolon verified"],
        }),
      },
      "test-plugin",
    );

    expect(
      listRegisteredUrlSchemes(kernel).some((s) => s.scheme === "memo"),
    ).toBe(true);
    expect(
      listEffectiveReadInspectors(kernel).some((i) => i.id === "test.parquet"),
    ).toBe(true);

    const memoRead = await executeReadTool(
      { path: "memo://hello" },
      { cwd: tmpDir },
      kernel,
    );
    expect(
      memoRead.content[0]?.type === "text" && memoRead.content[0].text,
    ).toContain("Memo content for memo://hello");

    fs.writeFileSync(path.join(tmpDir, "data.parquet"), "PAR1", "utf8");
    const pqRead = await executeReadTool(
      { path: "data.parquet" },
      { cwd: tmpDir },
      kernel,
    );
    expect(
      pqRead.content[0]?.type === "text" && pqRead.content[0].text,
    ).toContain("mock-parquet rows=10");

    const writeRes = await executeWriteTool(
      { path: "hello.ts", content: "export const ok = true;\n" },
      { cwd: tmpDir },
      kernel,
    );
    expect(
      writeRes.content[0]?.type === "text" && writeRes.content[0].text,
    ).toContain("Formatter hint: trailing semicolon verified");

    // Verify bash spill -> `proc://spill/<id>` slice read & grep
    const hugeLines = Array.from(
      { length: 800 },
      (_, idx) => `log-line-${idx + 1}: ${idx === 449 ? "CRITICAL_NEEDLE_450" : "normal payload text padding"}`,
    ).join("\n");
    const formattedSpill = formatBashInlineOutput(hugeLines, {
      sessionId: "sess-spill",
      jobId: "fg_test_spill",
      spillDir: path.join(tmpDir, "spills"),
      maxChars: 2000,
    });
    expect(formattedSpill.truncated).toBe(true);
    expect(formattedSpill.text).toContain("proc://spill/fg_test_spill");

    const spillSlice = await executeReadTool(
      { path: "proc://spill/fg_test_spill:448-452" },
      { cwd: tmpDir, metadata: { sessionId: "sess-spill" } },
      kernel,
    );
    const spillSliceText =
      spillSlice.content[0]?.type === "text" ? spillSlice.content[0].text : "";
    expect(spillSliceText).toContain("CRITICAL_NEEDLE_450");

    const spillGrep = await executeGrepTool(
      { pattern: "CRITICAL_NEEDLE", path: "proc://spill/fg_test_spill" },
      { cwd: tmpDir, metadata: { sessionId: "sess-spill" } },
      kernel,
    );
    expect(
      spillGrep.content[0]?.type === "text" && spillGrep.content[0].text,
    ).toContain("CRITICAL_NEEDLE_450");
    expect(defaultOutputSpillStore.readSpill("fg_test_spill")).not.toBeNull();
  });

  it("keeps TypeScript LspWorkspaceService warm, supports symbols/codeAction, and attaches post-edit TS errors automatically (WP-3)", async () => {
    const kernel = createKernel();
    setWriteProcessorTimeoutBypassForTest(kernel, true);
    registerCoreLspTool(kernel);

    try {
      fs.writeFileSync(
        path.join(tmpDir, "tsconfig.json"),
        JSON.stringify({
          compilerOptions: {
            strict: true,
            target: "ES2022",
            module: "ESNext",
            moduleResolution: "Bundler",
          },
        }),
        "utf8",
      );

      const validTs = [
        "export function addNumbers(a: number, b: number): number {",
        "  return a + b;",
        "}",
        "",
      ].join("\n");
      const cleanWrite = await executeWriteTool(
        { path: "math.ts", content: validTs },
        { cwd: tmpDir },
        kernel,
      );
      const cleanWriteText =
        cleanWrite.content[0]?.type === "text" ? cleanWrite.content[0].text : "";
      expect(cleanWriteText).not.toContain("Diagnostics (");

      // Introduce a TypeScript type error via `edit` (`replace` mode) -> `edit` result immediately includes TS2322!
      const brokenEdit = await executeEditTool(
        {
          path: "math.ts",
          old_string: "  return a + b;",
          new_string: '  return "not-a-number";',
        },
        { cwd: tmpDir },
        kernel,
      );
      expect(brokenEdit.isError).toBeFalsy();
      const brokenText =
        brokenEdit.content[0]?.type === "text" ? brokenEdit.content[0].text : "";
      expect(brokenText).toContain("Diagnostics (1 error)");
      expect(brokenText).toContain("TS2322");

      // Query document symbols via warm `lsp` tool
      const symRes = await executeLspTool(
        { action: "symbols", path: "math.ts" },
        { cwd: tmpDir },
        kernel,
      );
      expect(symRes.isError).toBeFalsy();
      expect(
        symRes.content[0]?.type === "text" && symRes.content[0].text,
      ).toContain("addNumbers");
    } finally {
      kernel.services.tryGet<LspWorkspaceService>("lsp")?.dispose();
    }
  }, 25_000);

  it("enforces fail-open timeout for production processors (including non-finite timeoutMs) while test bypass awaits completion", async () => {
    vi.useFakeTimers();
    const createDeferred = <T,>() => {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((res) => {
        resolve = res;
      });
      return { promise, resolve };
    };
    const stalled = createDeferred<
      | {
          diagnostics: Array<{
            path: string;
            line: number;
            severity: "error";
            message: string;
          }>;
        }
      | undefined
    >();
    const nonFiniteStalled = createDeferred<
      | {
          diagnostics: Array<{
            path: string;
            line: number;
            severity: "error";
            message: string;
          }>;
        }
      | undefined
    >();
    const deferredStarted = createDeferred<void>();
    const deferredResult = createDeferred<
      | {
          diagnostics: Array<{
            path: string;
            line: number;
            severity: "error";
            code: string;
            message: string;
          }>;
        }
      | undefined
    >();

    try {
      const finiteKernel = createKernel();
      finiteKernel.contributions.add(
        TOOL_WRITE_PROCESSOR_POINT,
        {
          id: "test.stalled-processor",
          timeoutMs: 20,
          process: () => stalled.promise,
        },
        "test-plugin",
      );

      const finitePromise = executeWriteTool(
        { path: "finite.ts", content: "export const a = 1;\n" },
        { cwd: tmpDir },
        finiteKernel,
      );
      await vi.advanceTimersByTimeAsync(20);
      const finiteRes = await finitePromise;
      const finiteText =
        finiteRes.content[0]?.type === "text" ? finiteRes.content[0].text : "";
      expect(finiteText).toContain("Wrote 2 lines");
      expect(finiteText).not.toContain("Diagnostics (");
      expect(fs.readFileSync(path.join(tmpDir, "finite.ts"), "utf8")).toBe(
        "export const a = 1;\n",
      );

      // External plugins passing non-finite timeoutMs must still fall back to default timeout.
      const nonFiniteKernel = createKernel();
      nonFiniteKernel.contributions.add(
        TOOL_WRITE_PROCESSOR_POINT,
        {
          id: "test.external-infinity-processor",
          timeoutMs: Number.POSITIVE_INFINITY,
          process: () => nonFiniteStalled.promise,
        },
        "external-plugin",
      );

      const nonFinitePromise = executeWriteTool(
        { path: "non-finite.ts", content: "export const n = 0;\n" },
        { cwd: tmpDir },
        nonFiniteKernel,
      );
      await vi.advanceTimersByTimeAsync(DEFAULT_WRITE_PROCESSOR_TIMEOUT_MS);
      const nonFiniteRes = await nonFinitePromise;
      const nonFiniteText =
        nonFiniteRes.content[0]?.type === "text"
          ? nonFiniteRes.content[0].text
          : "";
      expect(nonFiniteText).toContain("Wrote 2 lines");
      expect(nonFiniteText).not.toContain("Diagnostics (");

      const bypassKernel = createKernel();
      setWriteProcessorTimeoutBypassForTest(bypassKernel, true);
      bypassKernel.contributions.add(
        TOOL_WRITE_PROCESSOR_POINT,
        {
          id: "test.deferred-processor",
          timeoutMs: 20,
          process: () => {
            deferredStarted.resolve();
            return deferredResult.promise;
          },
        },
        "test-plugin",
      );
      bypassKernel.contributions.add(
        TOOL_WRITE_PROCESSOR_POINT,
        {
          id: "test.throwing-processor",
          timeoutMs: 20,
          process: async () => {
            throw new Error("boom");
          },
        },
        "test-plugin",
      );

      const bypassPromise = executeWriteTool(
        { path: "bypass.ts", content: "export const b = 2;\n" },
        { cwd: tmpDir },
        bypassKernel,
      );
      await deferredStarted.promise;
      // Advance virtual time well past default timeout: test bypass must await completion.
      await vi.advanceTimersByTimeAsync(60_000);
      deferredResult.resolve({
        diagnostics: [
          {
            path: "bypass.ts",
            line: 1,
            severity: "error",
            code: "TS9999",
            message: "deferred diagnostic arrived",
          },
        ],
      });

      const bypassRes = await bypassPromise;
      const bypassText =
        bypassRes.content[0]?.type === "text"
          ? bypassRes.content[0].text
          : "";
      expect(bypassText).toContain("Diagnostics (1 error)");
      expect(bypassText).toContain("TS9999");
      expect(bypassText).toContain("deferred diagnostic arrived");
    } finally {
      stalled.resolve(undefined);
      nonFiniteStalled.resolve(undefined);
      deferredResult.resolve(undefined);
      vi.useRealTimers();
    }
  });

  it("drives a client-rendered SPA via native headless CDP browser (snapshot, fill, click, console, screenshot) (WP-4)", async () => {
    const chromeBin = findLocalChromiumBinary();
    if (!chromeBin) {
      return;
    }

    const spaHtml = `<!doctype html>
<html>
  <head><title>Mira SPA Probe</title></head>
  <body>
    <div id="root"></div>
    <script>
      const root = document.getElementById("root");
      root.innerHTML = \`
        <h1>Client SPA Loaded</h1>
        <input id="name-input" placeholder="Enter name" value="" />
        <button id="greet-btn">Greet</button>
        <p id="greeting">Waiting</p>
      \`;
      document.getElementById("greet-btn").addEventListener("click", () => {
        const val = document.getElementById("name-input").value;
        document.getElementById("greeting").textContent = "Hello, " + val + "!";
        console.error("ProbeWarningLog:" + val);
      });
    </script>
  </body>
</html>`;

    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(spaHtml);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    const browser = new BrowserToolManager();
    const ctx = { cwd: tmpDir, metadata: { sessionId: "sess-cdp-test" } };

    try {
      // Auto-upgrades empty `<div id="root"></div>` SPA shell to headless CDP!
      const openRes = await browser.execute(
        { action: "open", url: `http://127.0.0.1:${port}/` },
        ctx,
      );
      expect(openRes.isError).toBeFalsy();
      const openText =
        openRes.content[0]?.type === "text" ? openRes.content[0].text : "";
      expect(openText).toContain("Client SPA Loaded");
      expect(openText).toContain("@e1");
      expect(openText).toContain("@e2");

      // Fill `@e1` input and click `@e2` button!
      await browser.execute(
        { action: "fill", target: "@e1", value: "MiraV2" },
        ctx,
      );
      const clickRes = await browser.execute(
        { action: "click", target: "@e2" },
        ctx,
      );
      const clickText =
        clickRes.content[0]?.type === "text" ? clickRes.content[0].text : "";
      expect(clickText).toContain("Hello, MiraV2!");

      // Console log captured
      const consoleRes = await browser.execute({ action: "console" }, ctx);
      expect(
        consoleRes.content[0]?.type === "text" && consoleRes.content[0].text,
      ).toContain("ProbeWarningLog:MiraV2");

      // Screenshot captured as valid PNG file + resource block
      const shotRes = await browser.execute({ action: "screenshot" }, ctx);
      expect(shotRes.isError).toBeFalsy();
      const resBlock = shotRes.content.find((b) => b.type === "resource");
      expect(resBlock?.type).toBe("resource");
      if (resBlock?.type === "resource") {
        const pngPath = resBlock.uri.replace(/^file:\/\//, "");
        expect(fs.existsSync(pngPath)).toBe(true);
        const bytes = fs.readFileSync(pngPath);
        expect(bytes[0]).toBe(0x89);
        expect(bytes[1]).toBe(0x50);
      }
    } finally {
      browser.disposeAll();
      server.close();
    }
  }, 30_000);

  it("dynamically refreshes live session edit tool variant on mid-session setModel and supports layered tools config RPC (WP-5)", async () => {
    const miraHome = path.join(tmpDir, "mira-home");
    const projectDir = path.join(tmpDir, "proj");
    fs.mkdirSync(miraHome, { recursive: true });
    fs.mkdirSync(projectDir, { recursive: true });

    let latestTools: readonly RuntimeSessionTool[] = [];
    let updateToolsCount = 0;

    const fakeRuntime: AgentRuntime = {
      id: "pi",
      capabilities: () => ({
        subagents: false,
        sessionResume: true,
        thinkingStream: true,
        approvalCallback: true,
        mcp: true,
        modelSwitching: true,
        modelProviders: true,
        costTracking: true,
        rewind: "in-place",
        steer: true,
        listModels: true,
        modelSwitchInTurn: true,
        permissionModes: ["review", "default", "auto", "turbo"],
        inProcessTools: true,
        builtinToolsOverridable: true,
        contextShake: true,
      }),
      supportedApis: () => [],
      listModels: async () => [
        {
          id: "claude-sonnet-4-5",
          name: "Claude Sonnet 4.5",
          provider: "anthropic",
        },
        {
          id: "deepseek-chat",
          name: "DeepSeek Chat",
          provider: "deepseek",
        },
      ],
      createSession: async (opts: SessionOptions): Promise<RuntimeSession> => {
        latestTools = opts.tools ?? [];
        return {
          ref: { runtimeId: "pi", sessionId: "sess-live-variant" },
          async *prompt(): AsyncIterable<RuntimeEvent> {
            yield { type: "turn.end", reason: "done" };
          },
          async abort() {},
          async setModel() {},
          async updateTools(tools) {
            latestTools = tools;
            updateToolsCount += 1;
          },
          async respond() {},
          async dispose() {},
        };
      },
      resumeSession: async () => {
        throw new Error("not used");
      },
    };

    const configStore = new MiraConfigStore(path.join(miraHome, "config.yml"));
    const kernel: Kernel = createKernel();
    kernel.services.register("runtime", fakeRuntime, "test");
    registerCoreFileTools(kernel);
    registerCoreLspTool(kernel);

    const models = new ModelService(kernel, { configStore });
    const sessions = new SessionService(kernel);
    const router = new CoreRpcRouter(kernel, sessions, models);

    // 1. Create session with strong model -> initial `edit` uses Hashline schema
    await router.dispatch("session.create", {
      cwd: projectDir,
      model: { provider: "anthropic", id: "claude-sonnet-4-5" },
    });
    const initialEdit = latestTools.find((t) => t.name === "edit");
    expect(initialEdit?.description).toContain("hashline patches");

    // 2. Switch model mid-session to DeepSeek -> `updateTools` fires immediately with `replace` schema!
    await router.dispatch("session.setModel", {
      sessionId: "sess-live-variant",
      model: { provider: "deepseek", id: "deepseek-chat" },
    });
    expect(updateToolsCount).toBeGreaterThanOrEqual(1);
    const switchedEdit = latestTools.find((t) => t.name === "edit");
    expect(switchedEdit?.description).toContain("old_string");
    expect(switchedEdit?.inputSchema.required).toEqual(["path"]);

    // 3. Verify `config.section` for `tools` namespace + project-scoped `tools.disable`
    const overview = (await router.dispatch("config.section", {
      namespace: "tools",
      cwd: projectDir,
    })) as {
      entries: Array<{ key: string }>;
    };
    expect(overview.entries.some((e) => e.key === "tools.edit.mode")).toBe(
      true,
    );
    expect(overview.entries.some((e) => e.key === "tools.lsp.enabled")).toBe(
      true,
    );

    await router.dispatch("tools.disable", {
      name: "grep",
      scope: "local",
      cwd: projectDir,
    });

    const items = (await router.dispatch("tools.list", {
      cwd: projectDir,
    })) as Array<{
      name: string;
      enabled: boolean;
    }>;
    expect(items.find((i) => i.name === "grep")?.enabled).toBe(false);
  });
});
