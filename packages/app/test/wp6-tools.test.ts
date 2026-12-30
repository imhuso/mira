import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Kernel } from "@mira/kernel";
import {
  TOOL_EXTENSION_POINT,
  type ToolProvider,
  type ToolResult,
} from "@mira/tool-api";
import { describe, expect, it } from "vitest";
import { InMemorySecretBackend } from "../src/secret-backend.ts";
import { createSecretService } from "../src/secret-store.ts";
import {
  CORE_AST_EDIT_TOOL_PROVIDER_ID,
  executeAstEditTool,
  registerCoreAstEditTool,
} from "../src/tools/ast-edit-tool.ts";
import {
  CORE_LSP_TOOL_PROVIDER_ID,
  executeLspTool,
  registerCoreLspTool,
} from "../src/tools/lsp-tool.ts";
import { resolveTypeScriptLibDir } from "../src/tools/ts-lsp-worker.ts";
import {
  registerCoreWebSearchTool,
  WEB_SEARCH_PROVIDER_EXTENSION_POINT,
  type WebSearchProvider,
} from "../src/tools/web-search-tool.ts";

/** Fake `sg` mimicking ast-grep's exit codes / stderr for each failure class. */
const FAKE_SG = `#!/bin/sh
if [ "$1" = "--version" ]; then echo "ast-grep 0.0.0-fake"; exit 0; fi
case "$*" in
  *"--lang klingon"*) echo "error: invalid value 'klingon' for '--lang <LANG>': klingon is not supported!" >&2; exit 2 ;;
  *"--pattern nomatch"*) exit 1 ;;
  *"--pattern broken"*) echo "Warning: Pattern contains an ERROR node and may cause unexpected results." >&2; exit 0 ;;
  *"missing-dir"*) echo "ERROR: Path not found: No such file or directory (os error 2)" >&2; exit 1 ;;
esac
echo "src/a.ts:1:fake-match $*"
`;

async function withPath<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  const original = process.env.PATH;
  process.env.PATH = dir;
  try {
    return await fn();
  } finally {
    process.env.PATH = original;
  }
}

function astEditProvider(): ToolProvider {
  const kernel = new Kernel();
  registerCoreAstEditTool(kernel);
  const provider = kernel.contributions
    .getAll<ToolProvider>(TOOL_EXTENSION_POINT)
    .find((p) => p.id === CORE_AST_EDIT_TOOL_PROVIDER_ID);
  if (!provider) throw new Error("ast_edit provider not registered");
  return provider;
}

function textOf(res: ToolResult): string {
  const first = res.content[0];
  return first?.type === "text" ? first.text : "";
}

describe("WP-6 Core lsp, ast_edit, and web_search tools", () => {
  const repoRoot = path.resolve(import.meta.dirname, "../../..");

  it("runs TypeScript LSP hover, definition, references, diagnostics, and rename preview on mira repo", async () => {
    const targetFile = "packages/app/src/tool-permissions.ts";
    // Locate `export function extractTargetPaths(` so source edits above it don't shift the probe.
    const symbolLine =
      fs
        .readFileSync(path.join(repoRoot, targetFile), "utf8")
        .split("\n")
        .findIndex((l) => l.startsWith("export function extractTargetPaths(")) + 1;
    expect(symbolLine).toBeGreaterThan(0);

    const diags = await executeLspTool(
      { action: "diagnostics", path: targetFile },
      { cwd: repoRoot },
    );
    expect(diags.isError).toBeFalsy();
    expect(diags.content[0]?.type === "text" && diags.content[0].text).toContain(
      "No diagnostics",
    );

    // column 17 is `extractTargetPaths`
    const hover = await executeLspTool(
      { action: "hover", path: targetFile, line: symbolLine, column: 18 },
      { cwd: repoRoot },
    );
    expect(hover.isError).toBeFalsy();
    expect(hover.content[0]?.type === "text" && hover.content[0].text).toContain(
      "extractTargetPaths",
    );

    const refs = await executeLspTool(
      { action: "references", path: targetFile, line: symbolLine, column: 18 },
      { cwd: repoRoot },
    );
    expect(refs.isError).toBeFalsy();
    expect(refs.content[0]?.type === "text" && refs.content[0].text).toContain(
      "tool-permissions.ts",
    );

    const renamePreview = await executeLspTool(
      {
        action: "rename",
        path: targetFile,
        line: symbolLine,
        column: 18,
        newName: "extractPathsDemo",
        apply: false,
      },
      { cwd: repoRoot },
    );
    expect(renamePreview.isError).toBeFalsy();
    expect(
      renamePreview.content[0]?.type === "text" && renamePreview.content[0].text,
    ).toContain("Rename preview");
  }, 20_000);

  it("rejects directory and glob paths in lsp with actionable errors and advertises available extensions", async () => {
    const dirRes = await executeLspTool(
      { action: "diagnostics", path: "packages/app/src/tools" },
      { cwd: repoRoot },
    );
    expect(dirRes.isError).toBe(true);
    const dirText = textOf(dirRes);
    expect(dirText).not.toContain('""');
    expect(dirText).toMatch(/directory|目录/);

    const globRes = await executeLspTool(
      { action: "diagnostics", path: "*" },
      { cwd: repoRoot },
    );
    expect(globRes.isError).toBe(true);
    const globText = textOf(globRes);
    expect(globText).toContain("`glob`");
    expect(globText).toContain("`grep`");

    const kernel = new Kernel();
    registerCoreLspTool(kernel);
    const provider = kernel.contributions
      .getAll<ToolProvider>(TOOL_EXTENSION_POINT)
      .find((p) => p.id === CORE_LSP_TOOL_PROVIDER_ID);
    expect(provider).toBeDefined();
    const defs = await provider!.listTools({ cwd: repoRoot });
    expect(defs).toHaveLength(1);
    expect(defs[0]!.description).toContain(".ts");
    expect(defs[0]!.description).toContain("Never pass a directory, glob");
  });

  it("resolves workspace node_modules/typescript/lib when defaultLibFilePath is missing (e.g. $bunfs)", () => {
    const resolved = resolveTypeScriptLibDir(
      [path.join(repoRoot, "packages/app/src/tools")],
      "/$bunfs/root/lib.esnext.full.d.ts",
    );
    expect(resolved).toBeDefined();
    expect(fs.existsSync(path.join(resolved!, "lib.d.ts"))).toBe(true);
    expect(resolved).toContain(path.join("node_modules", "typescript", "lib"));

    // Falls back to existing defaultLibFilePath when no workspace node_modules is present
    const isolatedDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-ts-lib-"));
    try {
      const fakeLib = path.join(isolatedDir, "lib.esnext.full.d.ts");
      fs.writeFileSync(fakeLib, "", "utf8");
      expect(resolveTypeScriptLibDir([isolatedDir], fakeLib)).toBe(isolatedDir);
      expect(
        resolveTypeScriptLibDir([isolatedDir], "/$bunfs/root/missing.d.ts"),
      ).toBeUndefined();
    } finally {
      fs.rmSync(isolatedDir, { recursive: true, force: true });
    }
  });

  it("does not expose ast_edit when no runnable ast-grep is on PATH", async () => {
    const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-no-sg-"));
    // A broken wrapper named `sg` must count as missing too.
    fs.writeFileSync(path.join(emptyDir, "sg"), "#!/bin/sh\nexit 127\n", { mode: 0o755 });
    try {
      await withPath(emptyDir, async () => {
        expect(await astEditProvider().listTools()).toEqual([]);
        const res = await executeAstEditTool({ pattern: "foo($X)" }, { cwd: repoRoot });
        expect(res.isError).toBe(true);
        expect(res.details).toEqual({ reason: "binary_missing" });
        expect(textOf(res)).toContain("`grep`");
        expect(textOf(res)).toContain("`edit`");
      });
    } finally {
      fs.rmSync(emptyDir, { recursive: true, force: true });
    }
  });

  it("exposes ast_edit and classifies outcomes when ast-grep is available", async () => {
    const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-fake-sg-"));
    fs.writeFileSync(path.join(binDir, "sg"), FAKE_SG, { mode: 0o755 });
    try {
      await withPath(binDir, async () => {
        const defs = await astEditProvider().listTools();
        expect(defs.map((d) => d.name)).toEqual(["ast_edit"]);

        const ok = await executeAstEditTool(
          { pattern: "foo($X)", rewrite: "bar($X)", lang: "ts", path: "src" },
          { cwd: repoRoot },
        );
        expect(ok.isError).toBeFalsy();
        expect(textOf(ok)).toContain("AST rewrite preview");
        expect(textOf(ok)).toContain("--pattern foo($X) --rewrite bar($X) --lang ts --color=never src");

        const badLang = await executeAstEditTool(
          { pattern: "foo($X)", lang: "klingon" },
          { cwd: repoRoot },
        );
        expect(badLang.isError).toBe(true);
        expect(badLang.details).toEqual({ reason: "invalid_lang" });
        expect(textOf(badLang)).toContain("tsx");

        const badPattern = await executeAstEditTool({ pattern: "broken" }, { cwd: repoRoot });
        expect(badPattern.isError).toBe(true);
        expect(badPattern.details).toEqual({ reason: "invalid_pattern" });

        const badPath = await executeAstEditTool(
          { pattern: "foo($X)", path: "missing-dir" },
          { cwd: repoRoot },
        );
        expect(badPath.isError).toBe(true);
        expect(badPath.details).toEqual({ reason: "path_not_found" });

        const none = await executeAstEditTool({ pattern: "nomatch" }, { cwd: repoRoot });
        expect(none.isError).toBeFalsy();
        expect(none.details).toEqual({ reason: "no_match" });
        expect(textOf(none)).toContain("No AST matches found");
      });
    } finally {
      fs.rmSync(binDir, { recursive: true, force: true });
    }
  });

  it("refuses web search for untrusted sessions and uses the project's endpoint for others", async () => {
    const kernel = new Kernel();
    kernel.services.register(
      "config.layered",
      {
        getEffectiveConfig: () => ({
          tools: {
            webSearch: {
              provider: "self-hosted",
              keyless: true,
              timeoutSec: 45,
              searxngUrl: "http://127.0.0.1:9",
            },
          },
        }),
      },
      "test",
    );
    const endpoints: (string | undefined)[] = [];
    const provider: WebSearchProvider = {
      id: "self-hosted",
      label: "Self-hosted",
      requiresEndpoint: true,
      async search(_query, opts) {
        endpoints.push(opts.endpoint);
        return [{ title: "T", url: "https://example.com/", snippet: "S" }];
      },
    };
    kernel.contributions.add(WEB_SEARCH_PROVIDER_EXTENSION_POINT, provider, "test");
    const webSearch = registerCoreWebSearchTool(kernel);

    const refused = await webSearch.search(
      { query: "mira", provider: "self-hosted" },
      { cwd: "/project", metadata: { untrustedOrigin: true } },
    );
    expect(refused.isError).toBe(true);
    await webSearch.search({ query: "mira" }, { cwd: "/project" });
    expect(endpoints).toEqual(["http://127.0.0.1:9"]);
  });

  it("executes web_search through plugin extension point and SecretService keychain", async () => {
    const kernel = new Kernel();
    const secrets = createSecretService({ backend: new InMemorySecretBackend() });
    const webSearch = registerCoreWebSearchTool(kernel, secrets);

    // No provider yet -> clear error
    const noProv = await webSearch.search({ query: "mira agent" });
    expect(noProv.isError).toBe(true);

    // Register a search provider plugin requiring a keychain secret
    const mockProvider: WebSearchProvider = {
      id: "demo-search",
      label: "Demo Search",
      secretKey: "search.demo.apiKey",
      async search(query, opts) {
        return [
          {
            title: `Result for ${query}`,
            url: `https://example.com/?q=${encodeURIComponent(query)}`,
            snippet: `Authenticated with key length ${opts.apiKey?.length ?? 0}`,
          },
        ];
      },
    };
    kernel.contributions.add(
      WEB_SEARCH_PROVIDER_EXTENSION_POINT,
      mockProvider,
      "plugin:demo-search",
    );

    // Missing secret -> tells user to run `mira secret set`
    const missingKey = await webSearch.search({ query: "site:example.com mira" });
    expect(missingKey.isError).toBe(true);
    expect(
      missingKey.content[0]?.type === "text" && missingKey.content[0].text,
    ).toContain("mira secret set search.demo.apiKey");

    // Store secret in keychain -> search succeeds with markdown citation links
    await secrets.set("search.demo.apiKey", "sk-secret-123");
    const ok = await webSearch.search({ query: "site:example.com mira" });
    expect(ok.isError).toBeFalsy();
    const okText = ok.content[0]?.type === "text" ? ok.content[0].text : "";
    expect(okText).toContain("[Result for site:example.com mira]");
    expect(okText).toContain("https://example.com/");
    expect(okText).toContain("key length 13");
  });
});
