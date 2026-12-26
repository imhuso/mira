import {
  LanguageSupport,
  StreamLanguage,
  syntaxHighlighting,
} from "@codemirror/language";
import type { Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { highlightCode, tagHighlighter, tags } from "@lezer/highlight";
import { BoundedCache } from "./bounded-cache.ts";

export interface LezerTokenSpan {
  readonly text: string;
  readonly cls?: string;
}

export type LezerHighlightedLines = readonly (readonly LezerTokenSpan[])[];

/**
 * Shared Lezer tag -> CSS class highlighter used by both CodeMirror 6
 * `EditorView` and synchronous Diff hunk rendering.
 * Colors are backed by `--cm-*` variables in `index.css` so dark/light
 * theme switching is 0ms pure CSS cascade.
 */
export const miraTagHighlighter = tagHighlighter([
  {
    tag: [
      tags.keyword,
      tags.controlKeyword,
      tags.operatorKeyword,
      tags.definitionKeyword,
      tags.moduleKeyword,
      tags.modifier,
    ],
    class: "lz-kw",
  },
  {
    tag: [
      tags.function(tags.variableName),
      tags.function(tags.propertyName),
      tags.function(tags.definition(tags.variableName)),
      tags.labelName,
    ],
    class: "lz-fn",
  },
  {
    tag: [
      tags.string,
      tags.special(tags.string),
      tags.regexp,
      tags.escape,
      tags.character,
    ],
    class: "lz-str",
  },
  {
    tag: [
      tags.typeName,
      tags.className,
      tags.namespace,
      tags.macroName,
      tags.annotation,
    ],
    class: "lz-ty",
  },
  {
    tag: [
      tags.number,
      tags.bool,
      tags.null,
      tags.atom,
      tags.self,
      tags.constant(tags.variableName),
      tags.special(tags.variableName),
    ],
    class: "lz-cst",
  },
  {
    tag: [
      tags.propertyName,
      tags.attributeName,
      tags.definition(tags.propertyName),
    ],
    class: "lz-prp",
  },
  {
    tag: [tags.comment, tags.lineComment, tags.blockComment, tags.docComment],
    class: "lz-cmt",
  },
  {
    tag: [tags.tagName, tags.inserted],
    class: "lz-tag",
  },
  {
    tag: [
      tags.operator,
      tags.compareOperator,
      tags.arithmeticOperator,
      tags.logicOperator,
      tags.bitwiseOperator,
    ],
    class: "lz-op",
  },
  {
    tag: [tags.punctuation, tags.separator, tags.bracket, tags.meta],
    class: "lz-punc",
  },
  {
    tag: [tags.heading],
    class: "lz-hd",
  },
  {
    tag: [tags.emphasis],
    class: "lz-em",
  },
  {
    tag: [tags.strong],
    class: "lz-st",
  },
]);

export const miraSyntaxExtension: Extension =
  syntaxHighlighting(miraTagHighlighter);

const LANG_CACHE = new Map<string, LanguageSupport | null>();

function resolveCmLanguageKey(filePath: string): string {
  const base = (filePath.split("/").pop() ?? filePath).toLowerCase();
  if (base === "dockerfile" || base.startsWith("dockerfile.") || base.endsWith(".dockerfile")) {
    return "dockerfile";
  }
  if (base === "cmakelists.txt") {
    return "cmake";
  }
  if (base === "makefile" || base === "gnumakefile") {
    return "sh";
  }
  if (base === "gemfile" || base === "rakefile" || base === "podfile") {
    return "rb";
  }
  if (base === "gradlew" || base === "mvnw") {
    return "sh";
  }
  if (base.startsWith(".env") || base === ".editorconfig" || base === ".npmrc") {
    return "properties";
  }
  const dot = base.lastIndexOf(".");
  return dot !== -1 ? base.slice(dot + 1) : base;
}

const SUPPORTED_CM_KEYS = new Set([
  "ts",
  "mts",
  "cts",
  "tsx",
  "js",
  "mjs",
  "cjs",
  "jsx",
  "json",
  "jsonc",
  "jsonl",
  "json5",
  "rs",
  "md",
  "mdx",
  "markdown",
  "css",
  "scss",
  "sass",
  "less",
  "html",
  "htm",
  "vue",
  "svelte",
  "astro",
  "xml",
  "svg",
  "py",
  "pyi",
  "yml",
  "yaml",
  "c",
  "h",
  "cc",
  "cpp",
  "cxx",
  "hpp",
  "go",
  "sql",
  "java",
  "kt",
  "kts",
  "groovy",
  "gradle",
  "scala",
  "sbt",
  "cs",
  "csharp",
  "dart",
  "m",
  "mm",
  "sh",
  "bash",
  "zsh",
  "fish",
  "toml",
  "dockerfile",
  "swift",
  "rb",
  "ruby",
  "proto",
  "properties",
  "ini",
  "env",
  "conf",
  "cfg",
  "cmake",
  "nginx",
  "ps1",
  "psm1",
  "lua",
  "r",
  "pl",
  "pm",
  "diff",
  "patch",
]);

export function resolveCmLanguageSupport(
  filePath: string,
): LanguageSupport | null {
  const key = resolveCmLanguageKey(filePath);

  const cached = LANG_CACHE.get(key);
  if (cached !== undefined) {
    return cached;
  }

  if (SUPPORTED_CM_KEYS.has(key)) {
    void loadLazyCmLanguage(key);
    return null;
  }

  LANG_CACHE.set(key, null);
  return null;
}

const LAZY_LANG_INFLIGHT = new Map<string, Promise<LanguageSupport | null>>();

export function preloadCmLanguage(filePath: string): Promise<LanguageSupport | null> {
  const key = resolveCmLanguageKey(filePath);
  const cached = LANG_CACHE.get(key);
  if (cached !== undefined) {
    return Promise.resolve(cached);
  }
  if (!SUPPORTED_CM_KEYS.has(key)) {
    LANG_CACHE.set(key, null);
    return Promise.resolve(null);
  }
  return loadLazyCmLanguage(key);
}

function loadLazyCmLanguage(ext: string): Promise<LanguageSupport | null> {
  const existing = LAZY_LANG_INFLIGHT.get(ext);
  if (existing) return existing;

  const task = (async (): Promise<LanguageSupport | null> => {
    let support: LanguageSupport | null = null;
    switch (ext) {
      case "ts":
      case "mts":
      case "cts": {
        const mod = await import("@codemirror/lang-javascript");
        support = mod.javascript({ typescript: true, jsx: false });
        break;
      }
      case "tsx": {
        const mod = await import("@codemirror/lang-javascript");
        support = mod.javascript({ typescript: true, jsx: true });
        break;
      }
      case "js":
      case "mjs":
      case "cjs": {
        const mod = await import("@codemirror/lang-javascript");
        support = mod.javascript({ typescript: false, jsx: false });
        break;
      }
      case "jsx": {
        const mod = await import("@codemirror/lang-javascript");
        support = mod.javascript({ typescript: false, jsx: true });
        break;
      }
      case "json":
      case "jsonc":
      case "jsonl":
      case "json5": {
        const mod = await import("@codemirror/lang-json");
        support = mod.json();
        break;
      }
      case "rs": {
        const mod = await import("@codemirror/lang-rust");
        support = mod.rust();
        break;
      }
      case "md":
      case "mdx":
      case "markdown": {
        const mod = await import("@codemirror/lang-markdown");
        support = mod.markdown();
        break;
      }
      case "css":
      case "scss":
      case "sass":
      case "less": {
        const mod = await import("@codemirror/lang-css");
        support = mod.css();
        break;
      }
      case "html":
      case "htm":
      case "vue":
      case "svelte":
      case "astro":
      case "xml":
      case "svg": {
        const mod = await import("@codemirror/lang-html");
        support = mod.html();
        break;
      }
      case "py":
      case "pyi": {
        const mod = await import("@codemirror/lang-python");
        support = mod.python();
        break;
      }
      case "yml":
      case "yaml": {
        const mod = await import("@codemirror/lang-yaml");
        support = mod.yaml();
        break;
      }
      case "c":
      case "h":
      case "cc":
      case "cpp":
      case "cxx":
      case "hpp": {
        const mod = await import("@codemirror/lang-cpp");
        support = mod.cpp();
        break;
      }
      case "go": {
        const mod = await import("@codemirror/lang-go");
        support = mod.go();
        break;
      }
      case "sql": {
        const mod = await import("@codemirror/lang-sql");
        support = mod.sql();
        break;
      }
      case "java": {
        const mod = await import("@codemirror/lang-java");
        support = mod.java();
        break;
      }
      case "kt":
      case "kts": {
        const mod = await import("@codemirror/legacy-modes/mode/clike");
        support = new LanguageSupport(StreamLanguage.define(mod.kotlin));
        break;
      }
      case "scala":
      case "sbt": {
        const mod = await import("@codemirror/legacy-modes/mode/clike");
        support = new LanguageSupport(StreamLanguage.define(mod.scala));
        break;
      }
      case "cs":
      case "csharp": {
        const mod = await import("@codemirror/legacy-modes/mode/clike");
        support = new LanguageSupport(StreamLanguage.define(mod.csharp));
        break;
      }
      case "dart": {
        const mod = await import("@codemirror/legacy-modes/mode/clike");
        support = new LanguageSupport(StreamLanguage.define(mod.dart));
        break;
      }
      case "m":
      case "mm": {
        const mod = await import("@codemirror/legacy-modes/mode/clike");
        support = new LanguageSupport(StreamLanguage.define(mod.objectiveC));
        break;
      }
      case "groovy":
      case "gradle": {
        const mod = await import("@codemirror/legacy-modes/mode/groovy");
        support = new LanguageSupport(StreamLanguage.define(mod.groovy));
        break;
      }
      case "sh":
      case "bash":
      case "zsh":
      case "fish": {
        const mod = await import("@codemirror/legacy-modes/mode/shell");
        support = new LanguageSupport(StreamLanguage.define(mod.shell));
        break;
      }
      case "toml": {
        const mod = await import("@codemirror/legacy-modes/mode/toml");
        support = new LanguageSupport(StreamLanguage.define(mod.toml));
        break;
      }
      case "dockerfile": {
        const mod = await import("@codemirror/legacy-modes/mode/dockerfile");
        support = new LanguageSupport(StreamLanguage.define(mod.dockerFile));
        break;
      }
      case "swift": {
        const mod = await import("@codemirror/legacy-modes/mode/swift");
        support = new LanguageSupport(StreamLanguage.define(mod.swift));
        break;
      }
      case "rb":
      case "ruby": {
        const mod = await import("@codemirror/legacy-modes/mode/ruby");
        support = new LanguageSupport(StreamLanguage.define(mod.ruby));
        break;
      }
      case "proto": {
        const mod = await import("@codemirror/legacy-modes/mode/protobuf");
        support = new LanguageSupport(StreamLanguage.define(mod.protobuf));
        break;
      }
      case "properties":
      case "ini":
      case "env":
      case "conf":
      case "cfg": {
        const mod = await import("@codemirror/legacy-modes/mode/properties");
        support = new LanguageSupport(StreamLanguage.define(mod.properties));
        break;
      }
      case "cmake": {
        const mod = await import("@codemirror/legacy-modes/mode/cmake");
        support = new LanguageSupport(StreamLanguage.define(mod.cmake));
        break;
      }
      case "nginx": {
        const mod = await import("@codemirror/legacy-modes/mode/nginx");
        support = new LanguageSupport(StreamLanguage.define(mod.nginx));
        break;
      }
      case "ps1":
      case "psm1": {
        const mod = await import("@codemirror/legacy-modes/mode/powershell");
        support = new LanguageSupport(StreamLanguage.define(mod.powerShell));
        break;
      }
      case "lua": {
        const mod = await import("@codemirror/legacy-modes/mode/lua");
        support = new LanguageSupport(StreamLanguage.define(mod.lua));
        break;
      }
      case "r": {
        const mod = await import("@codemirror/legacy-modes/mode/r");
        support = new LanguageSupport(StreamLanguage.define(mod.r));
        break;
      }
      case "pl":
      case "pm": {
        const mod = await import("@codemirror/legacy-modes/mode/perl");
        support = new LanguageSupport(StreamLanguage.define(mod.perl));
        break;
      }
      case "diff":
      case "patch": {
        const mod = await import("@codemirror/legacy-modes/mode/diff");
        support = new LanguageSupport(StreamLanguage.define(mod.diff));
        break;
      }
    }
    LANG_CACHE.set(ext, support);
    return support;
  })().catch(() => null);

  LAZY_LANG_INFLIGHT.set(ext, task);
  return task;
}

/**
 * Resolves CodeMirror 6 `LanguageSupport` for `filePath`, awaiting lazy grammar
 * chunks so editors can reconfigure syntax highlighting in-place on first open.
 */
export async function loadCmLanguageSupportAsync(
  filePath: string,
): Promise<LanguageSupport | null> {
  const sync = resolveCmLanguageSupport(filePath);
  if (sync) return sync;

  const key = resolveCmLanguageKey(filePath);
  if (!SUPPORTED_CM_KEYS.has(key)) {
    return null;
  }
  return loadLazyCmLanguage(key);
}

export const miraEditorTheme: Extension = EditorView.theme({
  "&": {
    height: "100%",
    backgroundColor: "var(--code-bg)",
    color: "var(--fg)",
    fontSize: "12.5px",
    fontFamily: "var(--font-mono)",
  },
  "&.cm-focused": {
    outline: "none",
  },
  ".cm-scroller": {
    overflow: "auto",
    lineHeight: "20px",
    fontFamily: "inherit",
    scrollbarGutter: "stable",
    paddingTop: "6px",
    paddingBottom: "24px",
  },
  ".cm-content": {
    padding: "0 16px 0 0",
    caretColor: "var(--brand)",
  },
  ".cm-line": {
    padding: "0 12px 0 10px",
  },
  ".cm-gutters": {
    backgroundColor: "var(--code-bg)",
    color: "var(--fg-subtle)",
    borderRight: "1px solid var(--border)",
    userSelect: "none",
  },
  ".cm-lineNumbers .cm-gutterElement": {
    minWidth: "44px",
    padding: "0 8px 0 10px",
    fontSize: "11.5px",
    fontVariantNumeric: "tabular-nums",
    cursor: "pointer",
  },
  ".cm-lineNumbers .cm-gutterElement:hover": {
    color: "var(--fg)",
  },
  ".cm-foldGutter .cm-gutterElement": {
    width: "16px",
    padding: "0 2px",
    color: "var(--fg-subtle)",
    cursor: "pointer",
    textAlign: "center",
  },
  ".cm-foldGutter .cm-gutterElement:hover": {
    color: "var(--fg)",
  },
  ".cm-foldPlaceholder": {
    backgroundColor: "var(--surface-raised)",
    border: "1px solid var(--border)",
    color: "var(--fg-muted)",
    borderRadius: "4px",
    padding: "0 5px",
    margin: "0 3px",
  },
  "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection":
    {
      backgroundColor: "color-mix(in srgb, var(--brand) 24%, transparent)",
    },
  ".cm-searchMatch": {
    backgroundColor: "color-mix(in srgb, var(--warning) 28%, transparent)",
    outline: "1px solid color-mix(in srgb, var(--warning) 55%, transparent)",
    borderRadius: "2px",
  },
  ".cm-searchMatch.cm-searchMatch-selected": {
    backgroundColor: "color-mix(in srgb, var(--brand) 34%, transparent)",
    outline: "1px solid var(--brand)",
  },
  ".cm-panels": {
    backgroundColor: "var(--surface)",
    color: "var(--fg)",
    borderBottom: "1px solid var(--border)",
    fontFamily: "var(--font-sans)",
    fontSize: "12px",
  },
  ".cm-search": {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: "6px",
    padding: "6px 10px",
  },
  ".cm-textfield": {
    height: "26px",
    borderRadius: "6px",
    border: "1px solid var(--border-strong)",
    backgroundColor: "var(--surface-raised)",
    color: "var(--fg)",
    padding: "0 8px",
    fontSize: "12px",
    outline: "none",
  },
  ".cm-button": {
    height: "26px",
    borderRadius: "6px",
    border: "1px solid var(--border)",
    backgroundImage: "none",
    backgroundColor: "var(--surface-raised)",
    color: "var(--fg-muted)",
    padding: "0 8px",
    fontSize: "11.5px",
    cursor: "pointer",
  },
  ".cm-button:hover": {
    backgroundColor: "var(--hover)",
    color: "var(--fg)",
  },
  ".cm-panel.cm-search label": {
    display: "inline-flex",
    alignItems: "center",
    gap: "4px",
    color: "var(--fg-muted)",
    fontSize: "11.5px",
  },
  ".cm-panel.cm-search [name=close]": {
    position: "static",
    marginLeft: "auto",
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    width: "24px",
    height: "24px",
    borderRadius: "6px",
    border: "none",
    backgroundColor: "transparent",
    color: "var(--fg-subtle)",
    fontSize: "14px",
    cursor: "pointer",
  },
  ".cm-panel.cm-search [name=close]:hover": {
    backgroundColor: "var(--hover)",
    color: "var(--fg)",
  },
});

const LEZER_LINE_CACHE_MAX = 180;
/**
 * Accumulated cache budget in approximate retained characters. Each token span
 * is charged 16x its length to account for the `{ text, cls }` object graph,
 * so a 100 KB source file retains well under 1 MB of budget while 180 files of
 * that size can no longer pin hundreds of megabytes of WebView memory.
 */
const LEZER_LINE_CACHE_MAX_COST = 2_200_000;
export const LEZER_MAX_HIGHLIGHT_CHARS = 120_000;
const lezerLineCache = new BoundedCache<string, LezerHighlightedLines>({
  maxCost: LEZER_LINE_CACHE_MAX_COST,
  maxEntries: LEZER_LINE_CACHE_MAX,
});

function countLezerTokens(lines: LezerHighlightedLines): number {
  let count = 0;
  for (const line of lines) count += line.length;
  return count;
}

export function isSupportedCmLanguage(filePath: string): boolean {
  return SUPPORTED_CM_KEYS.has(resolveCmLanguageKey(filePath));
}

export function hasLezerLanguageSupport(filePath: string): boolean {
  return resolveCmLanguageSupport(filePath) !== null;
}

/**
 * Synchronously tokenizes code into per-line spans using Lezer's compiled LR parser.
 * Typical diff hunks (50–300 lines) finish in ~0.3–1.2ms with zero async state flip.
 * Returns `null` if the file extension does not have a Lezer grammar or exceeds
 * `LEZER_MAX_HIGHLIGHT_CHARS` (preventing main-thread stalls on huge/minified files).
 */
export function highlightLinesSyncWithLezer(
  code: string,
  filePath: string,
): LezerHighlightedLines | null {
  if (!code) return [[]];
  if (code.length > LEZER_MAX_HIGHLIGHT_CHARS) return null;
  const support = resolveCmLanguageSupport(filePath);
  if (!support) return null;

  const key = `${support.language.name}\0${code.length}\0${code}`;
  const hit = lezerLineCache.get(key);
  if (hit) {
    return hit;
  }

  const tree = support.language.parser.parse(code);
  const lines: LezerTokenSpan[][] = [[]];
  let currentLine = lines[0]!;

  highlightCode(
    code,
    tree,
    miraTagHighlighter,
    (text, classes) => {
      if (!text) return;
      const last = currentLine[currentLine.length - 1];
      const cls = classes || undefined;
      if (last && last.cls === cls) {
        currentLine[currentLine.length - 1] = cls
          ? { text: last.text + text, cls }
          : { text: last.text + text };
      } else {
        currentLine.push(cls ? { text, cls } : { text });
      }
    },
    () => {
      currentLine = [];
      lines.push(currentLine);
    },
  );

  lezerLineCache.set(key, lines, code.length + countLezerTokens(lines) * 16);
  return lines;
}
