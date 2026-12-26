export type ComposerTriggerKind = "mention" | "action";
export type ComposerTriggerMarker = "@" | "/";

export interface ComposerTriggerMatch {
  readonly kind: ComposerTriggerKind;
  readonly marker: ComposerTriggerMarker;
  readonly query: string;
  readonly replaceStart: number;
  readonly replaceEnd: number;
}

/**
 * Valid boundary character right before a special trigger marker (`@`, `/`):
 * whitespace, opening/separating punctuation (ASCII + CJK), or any CJK ideograph so typing
 * Chinese without spaces (e.g. `帮我看下@App.tsx`, `用/release-check`) triggers naturally,
 * while emails (`a@b.com`), URLs (`https://x`), and ratios (`a/b`) never false-trigger.
 */
const BOUNDARY_CHAR_RE =
  /[\s([{"'`,;:!?，。！？：；、（【「『《\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff]/;

function hasTriggerBoundary(before: string, markerIndex: number): boolean {
  if (markerIndex <= 0) return true;
  return BOUNDARY_CHAR_RE.test(before[markerIndex - 1] ?? "");
}

/**
 * Detects an active special marker token immediately preceding `cursor`:
 * - `@query`: Mentions (files, folders, `@git:diff`, MCP & plugin tools)
 * - `/query`: Skills & Commands (`SKILL.md` skills + quick slash commands; single segment so `/Users/...` is ignored)
 */
export function detectComposerTrigger(
  text: string,
  cursor: number,
): ComposerTriggerMatch | null {
  const clamped = Math.max(0, Math.min(text.length, cursor));
  const before = text.slice(0, clamped);
  const afterChar = text[clamped] ?? "";
  if (afterChar && !/\s/.test(afterChar)) {
    return null;
  }

  // Scan backward from cursor to the nearest whitespace to inspect the current token tail.
  let scan = clamped - 1;
  while (scan >= 0 && !/\s/.test(before[scan]!)) {
    const ch = before[scan]!;
    if (ch === "@" || ch === "/") {
      if (!hasTriggerBoundary(before, scan)) {
        scan--;
        continue;
      }
      const query = before.slice(scan + 1, clamped);

      if (ch === "@") {
        if (query.includes("@")) return null;
        return {
          kind: "mention",
          marker: "@",
          query,
          replaceStart: scan,
          replaceEnd: clamped,
        };
      }

      if (ch === "/") {
        // Multi-segment paths (`/Users/me/...`) are filesystem paths, not slash commands/skills.
        if (query.includes("/")) return null;
        return {
          kind: "action",
          marker: "/",
          query,
          replaceStart: scan,
          replaceEnd: clamped,
        };
      }
    }
    scan--;
  }

  return null;
}

export function applyTokenReplacement(
  text: string,
  replaceStart: number,
  replaceEnd: number,
  inserted: string,
): { readonly nextText: string; readonly nextCursor: number } {
  const prefix = text.slice(0, replaceStart);
  const suffix = text.slice(replaceEnd);
  const needsTrailingSpace =
    inserted.length > 0 &&
    !inserted.endsWith(" ") &&
    (suffix.length === 0 || !/^\s/.test(suffix));
  const chunk = needsTrailingSpace ? `${inserted} ` : inserted;
  const nextText = `${prefix}${chunk}${suffix}`;
  return {
    nextText,
    nextCursor: prefix.length + chunk.length,
  };
}

export function insertAtCursor(
  text: string,
  selectionStart: number,
  selectionEnd: number,
  token: string,
  withTrailingSpace = true,
): { readonly nextText: string; readonly nextCursor: number } {
  const prefix = text.slice(0, selectionStart);
  const suffix = text.slice(selectionEnd);
  const needsLeadingSpace =
    prefix.length > 0 && !BOUNDARY_CHAR_RE.test(prefix[prefix.length - 1] ?? "");
  const needsTrailing =
    withTrailingSpace &&
    !token.endsWith(" ") &&
    (suffix.length === 0 || !/^\s/.test(suffix));
  const chunk = `${needsLeadingSpace ? " " : ""}${token}${needsTrailing ? " " : ""}`;
  const nextText = `${prefix}${chunk}${suffix}`;
  return {
    nextText,
    nextCursor: prefix.length + chunk.length,
  };
}

export function formatWorkspaceRef(
  rawPath: string,
  cwdPath: string,
  isFolder = false,
): string {
  const cleanRoot = cwdPath.replace(/\/+$/, "");
  const cleanRaw = rawPath.replace(/\/+$/, "");
  let ref = cleanRaw;
  if (cleanRoot && cleanRoot !== "." && cleanRaw === cleanRoot) {
    ref = ".";
  } else if (
    cleanRoot &&
    cleanRoot !== "." &&
    cleanRaw.startsWith(`${cleanRoot}/`)
  ) {
    ref = cleanRaw.slice(cleanRoot.length + 1);
  } else {
    ref = cleanRaw.replace(/^\/(?:Users|home)\/[^/]+/, "~");
  }
  if (isFolder && ref !== "." && !ref.endsWith("/")) {
    ref = `${ref}/`;
  }
  return `@${ref}`;
}

/** Derives unique workspace folder paths (up to depth 3) from relative file paths. */
export function extractWorkspaceFolders(files: readonly string[]): string[] {
  const dirs = new Set<string>();
  for (const rel of files) {
    const parts = rel.split("/").filter(Boolean);
    let acc = "";
    for (let i = 0; i < Math.min(parts.length - 1, 3); i++) {
      acc = acc ? `${acc}/${parts[i]}` : parts[i]!;
      dirs.add(`${acc}/`);
    }
  }
  return [...dirs].sort((a, b) => a.localeCompare(b));
}

/** Scores a path against a lowercase query (`null` when not matching). Lower score = better rank. */
export function scorePathMatch(relPath: string, lowerQuery: string): number | null {
  if (!lowerQuery) return 100 + relPath.split("/").length;
  const clean = relPath.replace(/\/+$/, "");
  const lowerPath = clean.toLowerCase();
  const base = (clean.split("/").pop() ?? clean).toLowerCase();

  if (base === lowerQuery) return 0;
  if (base.startsWith(lowerQuery)) return 10 + (base.length - lowerQuery.length);
  if (lowerPath.startsWith(lowerQuery)) return 30 + lowerPath.length;
  const baseIdx = base.indexOf(lowerQuery);
  if (baseIdx >= 0) return 50 + baseIdx;
  const pathIdx = lowerPath.indexOf(lowerQuery);
  if (pathIdx >= 0) return 80 + pathIdx;
  return null;
}

/** Scores a skill against a lowercase query (`null` when not matching). Lower score = better rank. */
export function scoreSkillMatch(
  name: string,
  description: string,
  lowerQuery: string,
): number | null {
  if (!lowerQuery) return 0;
  const lowerName = name.toLowerCase();
  if (lowerName === lowerQuery) return 0;
  if (lowerName.startsWith(lowerQuery)) return 10 + (lowerName.length - lowerQuery.length);
  const nameIdx = lowerName.indexOf(lowerQuery);
  if (nameIdx >= 0) return 30 + nameIdx;
  const descIdx = description.toLowerCase().indexOf(lowerQuery);
  if (descIdx >= 0) return 70 + descIdx;
  return null;
}

export type ToolIconCategory =
  | "browser"
  | "database"
  | "git"
  | "terminal"
  | "mcp";

export function resolveToolIconCategory(name: string): ToolIconCategory {
  const lower = name.toLowerCase();
  if (/(browser|playwright|puppeteer|chrome|web|fetch|search)/.test(lower)) {
    return "browser";
  }
  if (/(postgres|mysql|sqlite|supabase|redis|db|database|prisma)/.test(lower)) {
    return "database";
  }
  if (/(git|github|gitlab|bitbucket)/.test(lower)) {
    return "git";
  }
  if (/(bash|shell|terminal|cli|exec)/.test(lower)) {
    return "terminal";
  }
  return "mcp";
}

export type ComposerInlineTokenKind =
  | "command"
  | "skill"
  | "file"
  | "folder"
  | "git"
  | "tool";

export interface ComposerInlineToken {
  readonly kind: ComposerInlineTokenKind;
  readonly from: number;
  readonly to: number;
  readonly raw: string;
  readonly label: string;
  readonly skillName?: string;
  readonly commandName?: string;
  readonly filePath?: string;
  readonly toolCategory?: ToolIconCategory;
  readonly clickable: boolean;
}

export interface ComposerInlineTokenContext {
  readonly skillNames: ReadonlySet<string>;
  readonly commandNames?: ReadonlySet<string>;
  readonly filePaths?: ReadonlySet<string>;
  readonly folderPaths?: ReadonlySet<string>;
  readonly toolNames?: ReadonlySet<string>;
}

const TOKEN_TERMINATOR_RE = /[\s)\]}'"`,;!?，。！？：；、）】」』》]/;
const CJK_CHAR_RE = /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff]/;

/**
 * Finds completed inline command & mention tokens (`/skill`, `@git:diff`, `@file`, `@tool`)
 * in `text` so the composer can render each as an atomic, clickable inline pill.
 * Any token currently overlapped by `activeTrigger` is skipped so typing/filtering is never interrupted.
 */
export function findComposerInlineTokens(
  text: string,
  ctx: ComposerInlineTokenContext,
  activeTrigger?: ComposerTriggerMatch | null,
): ComposerInlineToken[] {
  if (!text) return [];
  const tokens: ComposerInlineToken[] = [];

  // Pre-build lowercase lookup for skills & built-in slash commands so case variants resolve cleanly.
  const skillLowerMap = new Map<string, string>();
  for (const name of ctx.skillNames) {
    skillLowerMap.set(name.toLowerCase(), name);
  }
  const commandLowerMap = new Map<string, string>();
  if (ctx.commandNames) {
    for (const name of ctx.commandNames) {
      commandLowerMap.set(name.toLowerCase(), name);
    }
  }

  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if ((ch !== "/" && ch !== "@") || !hasTriggerBoundary(text, i)) {
      i++;
      continue;
    }

    // Scan forward until whitespace, closing punctuation, or (for `/skill`) CJK/slash.
    let j = i + 1;
    while (j < text.length) {
      const c = text[j]!;
      if (TOKEN_TERMINATOR_RE.test(c)) break;
      if (ch === "/" && (c === "/" || CJK_CHAR_RE.test(c))) break;
      j++;
    }

    // For `/skill`, if immediately followed by another `/` (e.g. `/Users/me`), it's a path, not a skill.
    if (ch === "/" && text[j] === "/") {
      // Skip the whole path segment sequence
      while (j < text.length && !/\s/.test(text[j]!)) j++;
      i = j;
      continue;
    }

    const body = text.slice(i + 1, j);
    if (!body) {
      i = j;
      continue;
    }

    // Skip token currently being edited by an active trigger menu.
    if (
      activeTrigger &&
      i < activeTrigger.replaceEnd &&
      j > activeTrigger.replaceStart
    ) {
      i = j;
      continue;
    }

    if (ch === "/") {
      const matchedCommand = ctx.commandNames?.has(body)
        ? body
        : commandLowerMap.get(body.toLowerCase());
      if (matchedCommand) {
        tokens.push({
          kind: "command",
          from: i,
          to: j,
          raw: text.slice(i, j),
          label: `/${matchedCommand}`,
          commandName: matchedCommand,
          clickable: false,
        });
        i = j;
        continue;
      }
      const matchedSkill =
        ctx.skillNames.has(body)
          ? body
          : skillLowerMap.get(body.toLowerCase());
      if (matchedSkill) {
        tokens.push({
          kind: "skill",
          from: i,
          to: j,
          raw: text.slice(i, j),
          label: `/${matchedSkill}`,
          skillName: matchedSkill,
          clickable: true,
        });
        i = j;
        continue;
      }
    } else if (ch === "@") {
      if (body === "git:diff" || body === "git:staged") {
        tokens.push({
          kind: "git",
          from: i,
          to: j,
          raw: text.slice(i, j),
          label: `@${body}`,
          clickable: true,
        });
        i = j;
        continue;
      }
      if (ctx.toolNames?.has(body)) {
        tokens.push({
          kind: "tool",
          from: i,
          to: j,
          raw: text.slice(i, j),
          label: `@${body}`,
          toolCategory: resolveToolIconCategory(body),
          clickable: false,
        });
        i = j;
        continue;
      }
      if (body.endsWith("/") && ctx.folderPaths?.has(body)) {
        tokens.push({
          kind: "folder",
          from: i,
          to: j,
          raw: text.slice(i, j),
          label: `@${body}`,
          filePath: body,
          clickable: false,
        });
        i = j;
        continue;
      }
      if (ctx.filePaths?.has(body)) {
        const base = body.split("/").pop() ?? body;
        tokens.push({
          kind: "file",
          from: i,
          to: j,
          raw: text.slice(i, j),
          label: `@${base}`,
          filePath: body,
          clickable: true,
        });
        i = j;
        continue;
      }
    }

    i = j;
  }

  return tokens;
}

/**
 * Returns true when `trigger` exactly overlaps an already-committed inline token
 * (same `[from, to]` range and `raw` text). Suppressing re-activation of the trigger
 * menu in this case keeps the pill intact as an atomic range so Backspace deletes
 * the entire command/mention in one press instead of decomposing it back to plain text.
 */
export function isTriggerOnCommittedToken(
  text: string,
  trigger: ComposerTriggerMatch | null,
  committedTokens: readonly ComposerInlineToken[],
): boolean {
  if (!trigger || committedTokens.length === 0) return false;
  for (const token of committedTokens) {
    if (
      token.from === trigger.replaceStart &&
      token.to === trigger.replaceEnd &&
      text.slice(token.from, token.to) === token.raw
    ) {
      return true;
    }
  }
  return false;
}
