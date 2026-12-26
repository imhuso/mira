import { describe, expect, it } from "vitest";
import {
  classifyFileBadge,
  getFileTypeIconPathForLang,
} from "../src/components/ui/file-type-icon.tsx";
import { parseInlineColorSwatch } from "../src/components/MarkdownContent.tsx";
import { parseDelimitedTable } from "../src/components/MarkdownCsvBlock.tsx";
import { hasAnsiEscape, parseAnsiLines } from "../src/lib/ansi-parser.ts";
import { loadCmLanguageSupportAsync } from "../src/lib/codemirror-setup.ts";
import {
  inferGrammarFromFilePath,
  parseInlineCodeFileRef,
} from "../src/lib/diff-parser.ts";
import { parseFenceInfo } from "../src/lib/markdown-utils.ts";

describe("FileTypeIcon classification & language icon mapping", () => {
  it("recognizes Java, Kotlin, Gradle, Maven, Vite, Vue, Svelte, Docker, and config files", () => {
    expect(classifyFileBadge("src/Main.java").kind).toBe("java");
    expect(classifyFileBadge("pom.xml").kind).toBe("java");
    expect(classifyFileBadge("App.kt").kind).toBe("kotlin");
    expect(classifyFileBadge("build.gradle.kts").kind).toBe("gradle");
    expect(classifyFileBadge("build.gradle").kind).toBe("gradle");
    expect(classifyFileBadge("vite.config.ts").kind).toBe("vite");
    expect(classifyFileBadge("vitest.config.mts").kind).toBe("vite");
    expect(classifyFileBadge("tailwind.config.js").kind).toBe("tailwind");
    expect(classifyFileBadge("src/App.vue").kind).toBe("vue");
    expect(classifyFileBadge("src/App.svelte").kind).toBe("svelte");
    expect(classifyFileBadge("Dockerfile").kind).toBe("docker");
    expect(classifyFileBadge("Dockerfile.prod").kind).toBe("docker");
    expect(classifyFileBadge("docker-compose.yml").kind).toBe("docker");
    expect(classifyFileBadge("tsconfig.json").kind).toBe("ts");
    expect(classifyFileBadge("package.json").kind).toBe("pkg");
    expect(classifyFileBadge("bun.lock").kind).toBe("lock");
    expect(classifyFileBadge("pnpm-lock.yaml").kind).toBe("lock");
    expect(classifyFileBadge(".gitignore").kind).toBe("git");
    expect(classifyFileBadge("Makefile").kind).toBe("make");
    expect(classifyFileBadge("CMakeLists.txt").kind).toBe("make");
    expect(classifyFileBadge("schema.graphql").kind).toBe("graphql");
    expect(classifyFileBadge("service.proto").kind).toBe("proto");
    expect(classifyFileBadge("schema.prisma").kind).toBe("prisma");
    expect(classifyFileBadge("main.tf").kind).toBe("terraform");
    expect(classifyFileBadge("icon.svg").kind).toBe("svg");
    expect(classifyFileBadge("banner.png").kind).toBe("image");
    expect(classifyFileBadge("metrics.csv").kind).toBe("table");
    expect(classifyFileBadge("Program.cs").kind).toBe("csharp");
    expect(classifyFileBadge("index.php").kind).toBe("php");
    expect(classifyFileBadge("Gemfile").kind).toBe("ruby");
    expect(classifyFileBadge("Main.scala").kind).toBe("scala");
    expect(classifyFileBadge("main.dart").kind).toBe("dart");
    expect(classifyFileBadge("init.lua").kind).toBe("lua");
    expect(classifyFileBadge("main.zig").kind).toBe("zig");
    expect(classifyFileBadge("mix.exs").kind).toBe("elixir");
  });

  it("maps fence language identifiers to FileTypeIcon paths", () => {
    expect(getFileTypeIconPathForLang("java")).toBe("file.java");
    expect(getFileTypeIconPathForLang("vite")).toBe("vite.config.ts");
    expect(getFileTypeIconPathForLang("dockerfile")).toBe("Dockerfile");
    expect(getFileTypeIconPathForLang("gradle")).toBe("build.gradle");
    expect(getFileTypeIconPathForLang("vue")).toBe("file.vue");
    expect(getFileTypeIconPathForLang("text")).toBeNull();
    expect(getFileTypeIconPathForLang("unknown-xyz")).toBeNull();
  });
});

describe("Shiki fence parsing & CodeMirror language support", () => {
  it("resolves expanded language aliases and passes through Shiki language tokens", () => {
    expect(parseFenceInfo("language-java").grammar).toBe("java");
    expect(parseFenceInfo("language-vue").grammar).toBe("vue");
    expect(parseFenceInfo("language-svelte").grammar).toBe("svelte");
    expect(parseFenceInfo("language-gradle").grammar).toBe("groovy");
    expect(parseFenceInfo("language-cs").grammar).toBe("csharp");
    expect(parseFenceInfo("language-proto").grammar).toBe("proto");
    expect(parseFenceInfo("language-prisma").grammar).toBe("prisma");
    expect(parseFenceInfo("language-tf").grammar).toBe("terraform");
    expect(parseFenceInfo("language-zig").grammar).toBe("zig");
    expect(parseFenceInfo("language-ansi").grammar).toBeNull();
    expect(parseFenceInfo("language-ansi").displayLang).toBe("ansi");
  });

  it("loads CodeMirror LanguageSupport on first open for TS, Java, Shell, TOML, Dockerfile, Swift, and Protobuf", async () => {
    const samples = [
      "src/app.ts",
      "src/App.tsx",
      "src/Main.java",
      "src/App.kt",
      "build.gradle",
      "scripts/deploy.sh",
      "Cargo.toml",
      "Dockerfile",
      "Dockerfile.prod",
      "ios/App.swift",
      "api/user.proto",
      ".env.local",
      "CMakeLists.txt",
      "nginx.conf",
      "Program.cs",
    ];
    for (const file of samples) {
      const support = await loadCmLanguageSupportAsync(file);
      expect(support, `expected CodeMirror support for ${file}`).not.toBeNull();
    }
  });
});

describe("Clickable inline file refs & grammar inference", () => {
  it("recognizes newly added extensions and special filenames", () => {
    expect(parseInlineCodeFileRef("build.gradle.kts")?.path).toBe("build.gradle.kts");
    expect(parseInlineCodeFileRef("vite.config.ts:12")?.startLine).toBe(12);
    expect(parseInlineCodeFileRef(".env.local")?.path).toBe(".env.local");
    expect(parseInlineCodeFileRef("Dockerfile.prod")?.path).toBe("Dockerfile.prod");
    expect(parseInlineCodeFileRef("Jenkinsfile")?.path).toBe("Jenkinsfile");
    expect(parseInlineCodeFileRef("schema.prisma")?.path).toBe("schema.prisma");
    expect(parseInlineCodeFileRef("assets/logo.png")?.path).toBe("assets/logo.png");
    expect(inferGrammarFromFilePath("Makefile")).toBe("make");
    expect(inferGrammarFromFilePath(".env.production")).toBe("dotenv");
  });
});

describe("ANSI parser, CSV parser, and inline color swatch", () => {
  it("parses ANSI SGR escape sequences into themed spans", () => {
    const raw = "\x1b[32mPASS\x1b[0m \x1b[1;31mFAIL\x1b[0m\nplain";
    expect(hasAnsiEscape(raw)).toBe(true);
    const lines = parseAnsiLines(raw);
    expect(lines).toHaveLength(2);
    expect(lines[0]?.[0]).toMatchObject({ text: "PASS", fgVar: "var(--success)" });
    expect(lines[0]?.[2]).toMatchObject({
      text: "FAIL",
      fgVar: "var(--danger)",
      bold: true,
    });
    expect(lines[1]?.[0]).toEqual({ text: "plain" });
  });

  it("parses CSV/TSV with quoted fields and rejects single-column text", () => {
    const csv = 'Name,Score\n"Alpha, Inc.",92\nBeta,85';
    const parsed = parseDelimitedTable(csv, ",");
    expect(parsed).toEqual({
      headers: ["Name", "Score"],
      rows: [
        ["Alpha, Inc.", "92"],
        ["Beta", "85"],
      ],
    });
    expect(parseDelimitedTable("just one column\nline 2", ",")).toBeNull();
  });

  it("detects valid inline CSS color tokens and rejects non-colors", () => {
    expect(parseInlineColorSwatch("#6b93f6")).toBe("#6b93f6");
    expect(parseInlineColorSwatch("#fff")).toBe("#fff");
    expect(parseInlineColorSwatch("rgb(24, 24, 27)")).toBe("rgb(24, 24, 27)");
    expect(parseInlineColorSwatch("hsl(210 50% 40% / 0.8)")).toBe(
      "hsl(210 50% 40% / 0.8)",
    );
    expect(parseInlineColorSwatch("#nothex")).toBeNull();
    expect(parseInlineColorSwatch("var(--brand)")).toBeNull();
  });
});
