/**
 * Unified path-glob compiler and matcher shared across rigor rules, change-gate
 * blockedPaths, workspace rule globs, glob tool, agent isolation offLimits, and
 * team-watch write/read guards.
 *
 * Supported syntax:
 * - `**\/` matches zero or more directory segments
 * - `**` matches any characters including `/`
 * - `*` matches zero or more characters within a single path segment (`[^/]*`)
 * - `?` matches a single character within a path segment (`[^/]`)
 * - `{a,b,c}` (including nested `{a,{b,c}}`) matches any brace alternative;
 *   braces without a top-level comma (e.g. `{id}`) or unclosed `{` match literally.
 */

export type PathGlobAnchorMode =
  /** Full path match (`^...$`). */
  | "exact"
  /** Path-segment boundary match (`(^|/)...($|/)`), stripping leading `./`, `/`, and trailing `/`. */
  | "segment"
  /** Directory/file prefix match (`^...(?:/.*)?$`), stripping leading `./`, `/`, and trailing `/`. */
  | "prefix";

export interface PathGlobOptions {
  readonly mode?: PathGlobAnchorMode;
  readonly caseInsensitive?: boolean;
}

const REGEX_META_CHARS = ".+^${}()|[]\\";
const COMPILED_CACHE_LIMIT = 512;
const compiledCache = new Map<string, RegExp>();

function findBalancedBraceAlternatives(
  pattern: string,
  openIdx: number,
): { readonly closeIdx: number; readonly parts: readonly string[] } | undefined {
  let depth = 0;
  const parts: string[] = [];
  let partStart = openIdx + 1;

  for (let i = openIdx; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        if (parts.length === 0) {
          // `{foo}` with no top-level comma is literal, not brace alternation.
          return undefined;
        }
        parts.push(pattern.slice(partStart, i));
        return { closeIdx: i, parts };
      }
    } else if (ch === "," && depth === 1) {
      parts.push(pattern.slice(partStart, i));
      partStart = i + 1;
    }
  }

  return undefined;
}

/**
 * Returns `true` when `pattern` contains wildcard or brace-alternation tokens
 * (`*`, `?`, or balanced `{a,b}`).
 */
export function hasPathGlobMagic(pattern: string): boolean {
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (ch === "*" || ch === "?") {
      return true;
    }
    if (ch === "{" && findBalancedBraceAlternatives(pattern, i)) {
      return true;
    }
  }
  return false;
}

function compileGlobBody(pattern: string): string {
  let out = "";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === "{") {
      const brace = findBalancedBraceAlternatives(pattern, i);
      if (brace) {
        out += `(?:${brace.parts.map((part) => compileGlobBody(part)).join("|")})`;
        i = brace.closeIdx;
        continue;
      }
      out += "\\{";
      continue;
    }
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        if (pattern[i + 2] === "/") {
          out += "(?:.*/)?";
          i += 2;
        } else {
          out += ".*";
          i += 1;
        }
      } else {
        out += "[^/]*";
      }
      continue;
    }
    if (ch === "?") {
      out += "[^/]";
      continue;
    }
    if (REGEX_META_CHARS.includes(ch)) {
      out += `\\${ch}`;
      continue;
    }
    out += ch;
  }
  return out;
}

/**
 * Compiles a path-glob pattern into a cached `RegExp`.
 */
export function compilePathGlob(pattern: string, options?: PathGlobOptions): RegExp {
  const mode = options?.mode ?? "exact";
  const caseInsensitive = options?.caseInsensitive ?? false;
  let normalized = pattern.replace(/\\/g, "/");
  if (mode === "segment" || mode === "prefix") {
    normalized = normalized.replace(/^\.\/+/, "").replace(/^\/+/, "").replace(/\/+$/, "");
  }

  const cacheKey = `${mode}:${caseInsensitive ? "i" : "s"}:${normalized}`;
  const cached = compiledCache.get(cacheKey);
  if (cached) return cached;

  const body = compileGlobBody(normalized);
  let source: string;
  if (mode === "segment") {
    source = `(^|/)${body}($|/)`;
  } else if (mode === "prefix") {
    source = `^${body}(?:/.*)?$`;
  } else {
    source = `^${body}$`;
  }

  const compiled = new RegExp(source, caseInsensitive ? "i" : "");
  if (compiledCache.size >= COMPILED_CACHE_LIMIT) {
    const oldest = compiledCache.keys().next();
    if (!oldest.done) compiledCache.delete(oldest.value);
  }
  compiledCache.set(cacheKey, compiled);
  return compiled;
}

/**
 * Matches `target` against `pattern` using the unified path-glob syntax.
 */
export function matchPathGlob(
  target: string,
  pattern: string,
  options?: PathGlobOptions,
): boolean {
  const trimmed = pattern.trim();
  if (!trimmed) return false;
  const normalizedTarget = target.replace(/\\/g, "/");
  try {
    return compilePathGlob(trimmed, options).test(normalizedTarget);
  } catch {
    return false;
  }
}
