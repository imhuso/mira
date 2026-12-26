import type {
  HighlighterCore,
  LanguageInput,
  ThemedToken,
} from "shiki/core";
import { BoundedCache } from "./bounded-cache.ts";

const DARK_THEME = "github-dark-default";
const LIGHT_THEME = "github-light-default";

type ShikiLangLoader = () => Promise<LanguageInput>;

let bundledLangMapsPromise: Promise<{
  readonly langs: Readonly<Record<string, ShikiLangLoader>>;
  readonly aliases: Readonly<Record<string, ShikiLangLoader>>;
}> | null = null;

function getBundledLangMaps(): Promise<{
  readonly langs: Readonly<Record<string, ShikiLangLoader>>;
  readonly aliases: Readonly<Record<string, ShikiLangLoader>>;
}> {
  if (!bundledLangMapsPromise) {
    bundledLangMapsPromise = import("shiki/langs").then((mod) => ({
      langs: mod.bundledLanguages as Readonly<Record<string, ShikiLangLoader>>,
      aliases: mod.bundledLanguagesAlias as Readonly<Record<string, ShikiLangLoader>>,
    }));
  }
  return bundledLangMapsPromise;
}

export interface HighlightTokenSpan {
  readonly content: string;
  readonly darkColor?: string;
  readonly lightColor?: string;
  readonly italic?: boolean;
  readonly bold?: boolean;
}

export type HighlightedLines = readonly (readonly HighlightTokenSpan[])[];

const MAX_HIGHLIGHT_CHARS = 40_000;
const MAX_CACHE_ENTRIES = 200;
const MAX_CACHE_COST = 1_200_000;

let highlighterPromise: Promise<HighlighterCore> | null = null;
const loadedLangs = new Set<string>();
const unsupportedLangs = new Set<string>();
const loadingLangs = new Map<string, Promise<boolean>>();
const tokenCache = new BoundedCache<string, HighlightedLines>({
  maxCost: MAX_CACHE_COST,
  maxEntries: MAX_CACHE_ENTRIES,
});

function tokenCost(code: string, lines: HighlightedLines): number {
  let tokenCount = 0;
  for (const line of lines) tokenCount += line.length;
  return code.length + tokenCount * 16;
}

function getHighlighter(): Promise<HighlighterCore> {
  if (!highlighterPromise) {
    highlighterPromise = Promise.all([
      import("shiki/core"),
      import("shiki/engine/javascript"),
    ])
      .then(([{ createHighlighterCore }, { createJavaScriptRegexEngine }]) =>
        createHighlighterCore({
          themes: [
            import("shiki/themes/github-dark-default.mjs"),
            import("shiki/themes/github-light-default.mjs"),
          ],
          langs: [],
          engine: createJavaScriptRegexEngine({ forgiving: true }),
        }),
      );
  }
  return highlighterPromise;
}

async function ensureLanguage(highlighter: HighlighterCore, grammar: string): Promise<boolean> {
  if (loadedLangs.has(grammar)) {
    return true;
  }
  if (unsupportedLangs.has(grammar)) {
    return false;
  }
  const inflight = loadingLangs.get(grammar);
  if (inflight) {
    return inflight;
  }
  const p = (async () => {
    const { langs, aliases } = await getBundledLangMaps();
    const loader = langs[grammar] ?? aliases[grammar];
    if (!loader) {
      unsupportedLangs.add(grammar);
      return false;
    }
    const mod = await loader();
    await highlighter.loadLanguage(mod);
    loadedLangs.add(grammar);
    return true;
  })()
    .catch(() => {
      unsupportedLangs.add(grammar);
      return false;
    })
    .finally(() => {
      loadingLangs.delete(grammar);
    });
  loadingLangs.set(grammar, p);
  return p;
}

function mapToken(token: ThemedToken): HighlightTokenSpan {
  const htmlStyle = token.htmlStyle;
  const darkColor = htmlStyle?.["--shiki-dark"];
  const lightColor = htmlStyle?.["--shiki-light"];
  const fontStyle = htmlStyle?.["--shiki-dark-font-style"] ?? htmlStyle?.["font-style"];
  const fontWeight = htmlStyle?.["--shiki-dark-font-weight"] ?? htmlStyle?.["font-weight"];
  return {
    content: token.content,
    ...(darkColor ? { darkColor } : {}),
    ...(lightColor ? { lightColor } : {}),
    ...(fontStyle === "italic" ? { italic: true } : {}),
    ...(fontWeight === "bold" || fontWeight === "600" || fontWeight === "700"
      ? { bold: true }
      : {}),
  };
}

function rememberCache(key: string, value: HighlightedLines, cost: number): void {
  tokenCache.set(key, value, cost);
}

/**
 * Pure O(1) cache lookup for highlighted tokens. Never runs Shiki synchronously
 * during React render so main-thread frames stay stall-free.
 */
export function getCachedHighlight(
  code: string,
  grammar: string | null,
): HighlightedLines | null {
  if (!grammar || !code || code.length > MAX_HIGHLIGHT_CHARS) {
    return null;
  }
  const key = `${grammar}\0${code}`;
  return tokenCache.get(key) ?? null;
}

export async function highlightCodeLines(
  code: string,
  grammar: string | null,
): Promise<HighlightedLines | null> {
  if (!grammar || !code || code.length > MAX_HIGHLIGHT_CHARS) {
    return null;
  }
  const key = `${grammar}\0${code}`;
  const cached = tokenCache.get(key);
  if (cached) {
    return cached;
  }
  try {
    const highlighter = await getHighlighter();
    const ok = await ensureLanguage(highlighter, grammar);
    if (!ok) {
      return null;
    }
    const res = highlighter.codeToTokens(code, {
      lang: grammar,
      themes: { dark: DARK_THEME, light: LIGHT_THEME },
      defaultColor: false,
    });
    const mapped = res.tokens.map((line) => line.map(mapToken));
    rememberCache(key, mapped, tokenCost(code, mapped));
    return mapped;
  } catch {
    return null;
  }
}
