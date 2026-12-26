import * as path from "node:path";

export interface OutlineSymbolEntry {
  readonly kind: string;
  readonly signature: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly depth: number;
}

const TS_JS_EXTS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".mts",
  ".cts",
]);

function countBraceDelta(line: string): number {
  let delta = 0;
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    const prev = i > 0 ? line[i - 1] : "";
    if (prev === "\\") continue;
    if (!inDouble && !inTemplate && ch === "'") {
      inSingle = !inSingle;
      continue;
    }
    if (!inSingle && !inTemplate && ch === '"') {
      inDouble = !inDouble;
      continue;
    }
    if (!inSingle && !inDouble && ch === "`") {
      inTemplate = !inTemplate;
      continue;
    }
    if (inSingle || inDouble || inTemplate) continue;
    if (ch === "/" && line[i + 1] === "/") break;
    if (ch === "{") delta++;
    else if (ch === "}") delta--;
  }
  return delta;
}

function findBraceBlockEnd(lines: readonly string[], startIdx: number): number {
  let depth = 0;
  let sawOpening = false;
  for (let i = startIdx; i < lines.length; i++) {
    const line = lines[i]!;
    const delta = countBraceDelta(line);
    if (line.includes("{")) sawOpening = true;
    depth += delta;
    if (sawOpening && depth <= 0) {
      return i + 1;
    }
    if (!sawOpening && i > startIdx + 6) {
      break;
    }
    if (!sawOpening && /;\s*$/.test(line.trim())) {
      return i + 1;
    }
  }
  return startIdx + 1;
}

function cleanSignature(line: string): string {
  return line
    .trim()
    .replace(/\s*\{\s*$/, "")
    .replace(/\s+/g, " ")
    .slice(0, 120);
}

function extractMarkdownOutline(lines: readonly string[]): OutlineSymbolEntry[] {
  const headings: { level: number; title: string; line: number }[] = [];
  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    if (/^\s*```/.test(raw)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = /^(#{1,6})\s+(.+)$/.exec(raw.trim());
    if (m) {
      headings.push({
        level: m[1]!.length,
        title: m[2]!.trim(),
        line: i + 1,
      });
    }
  }
  return headings.map((h, idx) => {
    let endLine = lines.length;
    for (let j = idx + 1; j < headings.length; j++) {
      if (headings[j]!.level <= h.level) {
        endLine = headings[j]!.line - 1;
        break;
      }
    }
    return {
      kind: `h${h.level}`,
      signature: `${"#".repeat(h.level)} ${h.title}`,
      startLine: h.line,
      endLine: Math.max(h.line, endLine),
      depth: h.level - 1,
    };
  });
}

function extractPythonOutline(lines: readonly string[]): OutlineSymbolEntry[] {
  const entries: OutlineSymbolEntry[] = [];
  const rawDefs: {
    indent: number;
    kind: string;
    sig: string;
    line: number;
  }[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const m = /^([ \t]*)(?:async\s+)?(class|def)\s+([A-Za-z_][A-Za-z0-9_]*.*)$/.exec(
      line,
    );
    if (m) {
      const indent = m[1]!.replace(/\t/g, "    ").length;
      if (indent <= 8) {
        rawDefs.push({
          indent,
          kind: m[2]!,
          sig: line.trim().replace(/:\s*$/, "").slice(0, 120),
          line: i + 1,
        });
      }
    }
  }

  for (let idx = 0; idx < rawDefs.length; idx++) {
    const cur = rawDefs[idx]!;
    let endLine = lines.length;
    for (let k = cur.line; k < lines.length; k++) {
      const l = lines[k]!;
      const trimmed = l.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const ind = (/^[ \t]*/.exec(l)?.[0] ?? "").replace(/\t/g, "    ").length;
      if (ind <= cur.indent && !trimmed.startsWith("@")) {
        endLine = k;
        break;
      }
    }
    while (endLine > cur.line && lines[endLine - 1]?.trim() === "") {
      endLine--;
    }
    entries.push({
      kind: cur.kind,
      signature: cur.sig,
      startLine: cur.line,
      endLine,
      depth: cur.indent > 0 ? 1 : 0,
    });
  }
  return entries;
}

function extractBraceLangOutline(
  lines: readonly string[],
  ext: string,
): OutlineSymbolEntry[] {
  const entries: OutlineSymbolEntry[] = [];
  let braceDepth = 0;

  const isTsJs = TS_JS_EXTS.has(ext);
  const isRust = ext === ".rs";
  const isGo = ext === ".go";

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmed = line.trim();
    const depthBefore = braceDepth;
    braceDepth = Math.max(0, braceDepth + countBraceDelta(line));

    if (
      !trimmed ||
      trimmed.startsWith("//") ||
      trimmed.startsWith("/*") ||
      trimmed.startsWith("*")
    ) {
      continue;
    }

    if (isTsJs && depthBefore === 0) {
      const mTop =
        /^(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(function|class|interface|type|enum|const|let)\s+([A-Za-z_$][A-Za-z0-9_$]*)/.exec(
          trimmed,
        );
      if (mTop) {
        const endLine = findBraceBlockEnd(lines, i);
        entries.push({
          kind: mTop[1]!,
          signature: cleanSignature(line),
          startLine: i + 1,
          endLine,
          depth: 0,
        });
        continue;
      }
    }

    if (isTsJs && depthBefore === 1) {
      const mMethod =
        /^(?:public\s+|private\s+|protected\s+|readonly\s+|static\s+|override\s+|async\s+|get\s+|set\s+)*([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:<[^>]+>)?\s*\([^;]*$/.exec(
          trimmed,
        );
      if (
        mMethod &&
        !["if", "for", "while", "switch", "catch", "return"].includes(
          mMethod[1]!,
        )
      ) {
        const endLine = findBraceBlockEnd(lines, i);
        entries.push({
          kind: "method",
          signature: cleanSignature(line),
          startLine: i + 1,
          endLine,
          depth: 1,
        });
      }
      continue;
    }

    if (isRust && depthBefore <= 1) {
      const mRs =
        /^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+|unsafe\s+|const\s+)*(fn|struct|enum|trait|impl|type|mod)\b/.exec(
          trimmed,
        );
      if (mRs) {
        const endLine = findBraceBlockEnd(lines, i);
        entries.push({
          kind: mRs[1]!,
          signature: cleanSignature(line),
          startLine: i + 1,
          endLine,
          depth: depthBefore,
        });
      }
      continue;
    }

    if (isGo && depthBefore === 0) {
      const mGo = /^(func|type|var|const)\b/.exec(trimmed);
      if (mGo) {
        const endLine = findBraceBlockEnd(lines, i);
        entries.push({
          kind: mGo[1]!,
          signature: cleanSignature(line),
          startLine: i + 1,
          endLine,
          depth: 0,
        });
      }
    }
  }

  return entries;
}

/**
 * Extracts a compact structural code/document outline (`:outline` selector in `read`)
 * with exact 1-indexed `start-end` line ranges so models can navigate large files cleanly.
 */
export function buildFileOutlineText(
  displayPath: string,
  tag: string,
  allLines: readonly string[],
): string {
  const ext = path.extname(displayPath).toLowerCase();
  const totalLines = allLines.length;

  let symbols: OutlineSymbolEntry[] = [];
  if (ext === ".md" || ext === ".mdx") {
    symbols = extractMarkdownOutline(allLines);
  } else if (ext === ".py" || ext === ".pyi") {
    symbols = extractPythonOutline(allLines);
  } else if (TS_JS_EXTS.has(ext) || ext === ".rs" || ext === ".go") {
    symbols = extractBraceLangOutline(allLines, ext);
  }

  const header = `[${displayPath}#${tag}] (${totalLines} lines, outline)`;
  if (symbols.length === 0) {
    // Fallback for unsupported or flat files: show first 30 lines summary
    const previewCount = Math.min(totalLines, 30);
    const preview = allLines
      .slice(0, previewCount)
      .map((l, idx) => `  ${idx + 1}: ${l.slice(0, 120)}`)
      .join("\n");
    const more =
      totalLines > previewCount
        ? `\n  ... (${totalLines - previewCount} more lines; use "${displayPath}:1-200" to read ranges)`
        : "";
    return `${header}\n(No structural symbols extracted; head preview:)\n${preview}${more}`;
  }

  const rows = symbols.slice(0, 250).map((s) => {
    const indent = "  ".repeat(s.depth);
    const rangeLabel =
      s.startLine === s.endLine
        ? `${s.startLine}`
        : `${s.startLine}-${s.endLine}`;
    return `${indent}${rangeLabel}: ${s.signature}`;
  });
  if (symbols.length > 250) {
    rows.push(`... (${symbols.length - 250} more symbols omitted)`);
  }
  rows.push(
    `\nUse "${displayPath}:<start>-<end>" to read specific sections before editing.`,
  );

  return `${header}\n${rows.join("\n")}`;
}
