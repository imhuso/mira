import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { StoredEvent } from "@mira/store-api";
import {
  formatUserPromptDisplayPlainText,
  isUserPromptDisplay,
  stripLeadingSkillBlock,
  type PathCompletionItem,
  type PathCompletionResult,
  type SessionOutcome,
} from "@mira/ui-api";
import type { LayeredConfigService } from "./config/layered-config-service.ts";

export interface ExtractedTurn {
  readonly user: string;
  readonly assistant: string;
}

export interface TitleSystemPromptResolution {
  readonly path?: string;
  readonly content?: string;
  readonly source?: "project" | "config" | "compat";
}

function expandHome(raw: string, homeDir = os.homedir()): string {
  if (raw === "~") return homeDir;
  if (raw.startsWith("~/") || raw.startsWith("~\\")) {
    return path.join(homeDir, raw.slice(2));
  }
  return raw;
}

/**
 * Resolves the session title system prompt file for a project directory.
 * Precedence:
 * 1. Explicit `session.titlePrompt` from global/project/local config (default `.mira/TITLE_SYSTEM.md`)
 * 2. Project `.mira/TITLE_SYSTEM.md`
 * 3. Read-only compatibility `.omp/TITLE_SYSTEM.md` (when `compat.omp.enabled` is true)
 */
export function resolveTitleSystemPrompt(
  cwd: string,
  configService?: LayeredConfigService,
): TitleSystemPromptResolution {
  if (!cwd) {
    return {};
  }
  const resolvedCwd = path.resolve(cwd);

  const miraDefaultPath = path.join(resolvedCwd, ".mira", "TITLE_SYSTEM.md");

  if (configService) {
    const explained = configService.explain("session.titlePrompt", {
      cwd: resolvedCwd,
    });
    const configured =
      typeof explained.value === "string" && explained.value.trim().length > 0
        ? explained.value.trim()
        : ".mira/TITLE_SYSTEM.md";

    // Project `.mira/TITLE_SYSTEM.md` always takes precedence over compat layer.
    if (explained.source === "compat" && fs.existsSync(miraDefaultPath)) {
      const content = safeReadUtf8(miraDefaultPath);
      if (content !== undefined) {
        return { path: miraDefaultPath, content, source: "project" };
      }
    }

    const candidate = path.isAbsolute(configured)
      ? configured
      : path.resolve(resolvedCwd, expandHome(configured));
    const content = safeReadUtf8(candidate);
    if (content !== undefined) {
      return {
        path: candidate,
        content,
        source:
          explained.source === "compat"
            ? "compat"
            : explained.source === "default"
              ? "project"
              : "config",
      };
    }

    // Fallback: if configured path didn't exist, check `.mira/TITLE_SYSTEM.md`
    if (candidate !== miraDefaultPath) {
      const fallbackContent = safeReadUtf8(miraDefaultPath);
      if (fallbackContent !== undefined) {
        return {
          path: miraDefaultPath,
          content: fallbackContent,
          source: "project",
        };
      }
    }
    return {};
  }

  // Without LayeredConfigService, check `.mira/TITLE_SYSTEM.md` only
  const projectContent = safeReadUtf8(miraDefaultPath);
  if (projectContent !== undefined) {
    return { path: miraDefaultPath, content: projectContent, source: "project" };
  }
  return {};
}

function safeReadUtf8(filePath: string): string | undefined {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return undefined;
    const text = fs.readFileSync(filePath, "utf8").trim();
    return text.length > 0 ? text : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Extracts user/assistant turns from persisted session events.
 */
export function extractSessionTurns(
  events: readonly StoredEvent[],
): readonly ExtractedTurn[] {
  const turns: ExtractedTurn[] = [];
  let current: { user: string; assistant: string } | undefined;

  for (const row of events) {
    if (row.type === "session.user_prompt") {
      const payload = row.payload as
        | {
            text?: unknown;
            source?: unknown;
            programmatic?: unknown;
            display?: unknown;
          }
        | undefined;
      if (payload?.source === "inbox" || payload?.source === "system") {
        continue;
      }
      let text = "";
      if (isUserPromptDisplay(payload?.display)) {
        text = formatUserPromptDisplayPlainText(payload.display, {
          includeDetails: true,
        }).trim();
      } else if (typeof payload?.text === "string") {
        text =
          payload.programmatic === true
            ? stripLeadingSkillBlock(payload.text).trim()
            : payload.text.trim();
      }
      if (current) {
        turns.push(current);
      }
      current = { user: text, assistant: "" };
    } else if (row.type === "session.event" && current) {
      const payload = row.payload as
        | { event?: { type?: string; text?: string } }
        | undefined;
      const ev = payload?.event;
      if (ev?.type === "text.delta" && typeof ev.text === "string") {
        current.assistant += ev.text;
      }
    }
  }
  if (current) {
    turns.push(current);
  }
  return turns;
}

/**
 * Builds searchable plaintext for SQLite FTS indexing, bounded to `maxChars`.
 */
export function buildSearchableContent(
  events: readonly StoredEvent[],
  maxChars = 32_000,
): string {
  const turns = extractSessionTurns(events);
  if (turns.length === 0) return "";
  const parts: string[] = [];
  let total = 0;
  for (let i = turns.length - 1; i >= 0; i--) {
    const t = turns[i]!;
    const block = [t.user, t.assistant].filter(Boolean).join("\n").trim();
    if (!block) continue;
    if (total + block.length > maxChars) {
      const remaining = Math.max(0, maxChars - total);
      if (remaining > 64) {
        parts.unshift(block.slice(0, remaining));
      }
      break;
    }
    parts.unshift(block);
    total += block.length + 2;
  }
  return parts.join("\n\n");
}

function truncateLine(text: string, maxLen = 140): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1)}…`;
}

/**
 * Builds a concise 2-3 line leave recap from session turns and optional outcome.
 */
export function buildExtractiveRecap(params: {
  readonly title?: string;
  readonly turns: readonly ExtractedTurn[];
  readonly outcome?: SessionOutcome;
}): string | null {
  const { turns, outcome } = params;
  if (turns.length === 0 && !outcome?.summary) {
    return null;
  }
  const lines: string[] = [];
  const lastTurn = turns[turns.length - 1];

  if (lastTurn?.user) {
    lines.push(`上次请求：${truncateLine(lastTurn.user, 120)}`);
  }

  if (outcome?.summary?.trim()) {
    lines.push(`当前进展：${truncateLine(outcome.summary, 140)}`);
  } else if (lastTurn?.assistant) {
    const firstSentence = lastTurn.assistant
      .split(/\n+/)
      .map((s) => s.trim())
      .find((s) => s.length > 0);
    if (firstSentence) {
      lines.push(`最近回复：${truncateLine(firstSentence, 140)}`);
    }
  }

  if (outcome?.userTodo && outcome.userTodo.length > 0) {
    lines.push(`待处理：${truncateLine(outcome.userTodo.join("；"), 120)}`);
  }

  if (lines.length === 0) {
    return null;
  }
  return lines.slice(0, 3).join("\n");
}

const WAITING_FOR_MOVE_PATTERNS: readonly RegExp[] = [
  /\/move\b/i,
  /session\.move/i,
  /mira\s+session\s+move/i,
  /(?:迁移|切换|移动).{0,12}(?:目录|工作目录|路径|仓库)/,
  /(?:move|switch|change)\s+(?:the\s+)?(?:session\s+)?(?:cwd|working\s+directory|directory)/i,
];

/**
 * Detects whether the previous turn ended while waiting for the user to move
 * the session to another working directory (E6 auto-continue).
 */
export function isSessionWaitingForMove(params: {
  readonly outcome?: SessionOutcome;
  readonly lastAssistantText?: string;
}): boolean {
  const candidates: string[] = [];
  if (params.outcome?.summary) {
    candidates.push(params.outcome.summary);
  }
  if (params.outcome?.userTodo) {
    candidates.push(...params.outcome.userTodo);
  }
  if (params.lastAssistantText) {
    candidates.push(params.lastAssistantText.slice(-1200));
  }
  if (candidates.length === 0) {
    return false;
  }
  const combined = candidates.join("\n");
  return WAITING_FOR_MOVE_PATTERNS.some((re) => re.test(combined));
}

/**
 * Completes directory paths for `/move <path>` (E6).
 *
 * Critical UX invariant: when the input path already refers to an exact existing
 * directory (and does not end with a path separator to descend inside it),
 * `exactMatch` is `true` and `items` is empty so sibling directories are NOT
 * suggested as noisy completions.
 */
export function completeDirectoryPath(
  rawQuery: string,
  baseCwd?: string,
  options?: { readonly limit?: number; readonly homeDir?: string },
): PathCompletionResult {
  const homeDir = options?.homeDir ?? os.homedir();
  const limit = Math.max(1, Math.min(100, options?.limit ?? 30));
  const query = rawQuery.trim();
  const base = baseCwd ? path.resolve(baseCwd) : homeDir;

  if (!query) {
    // List subdirectories of current working directory
    const items = listSubdirectories(base, "", "", limit);
    return {
      query: rawQuery,
      resolvedBase: base,
      exactMatch: false,
      items,
    };
  }

  const endsWithSep = query.endsWith("/") || query.endsWith(path.sep);
  const expanded = expandHome(query, homeDir);
  const resolved = path.isAbsolute(expanded)
    ? path.resolve(expanded)
    : path.resolve(base, expanded);

  // If the user typed an exact existing directory WITHOUT a trailing slash,
  // do NOT pop sibling completions!
  if (!endsWithSep) {
    try {
      const stat = fs.statSync(resolved);
      if (stat.isDirectory()) {
        return {
          query: rawQuery,
          resolvedBase: resolved,
          exactMatch: true,
          items: [],
        };
      }
    } catch {
      // Not an exact existing directory; fall through to prefix completion.
    }
  }

  if (endsWithSep) {
    const items = listSubdirectories(resolved, query, "", limit);
    return {
      query: rawQuery,
      resolvedBase: resolved,
      exactMatch: false,
      items,
    };
  }

  const lastSlash = Math.max(query.lastIndexOf("/"), query.lastIndexOf(path.sep));
  const displayParent = lastSlash >= 0 ? query.slice(0, lastSlash + 1) : "";
  const prefix = lastSlash >= 0 ? query.slice(lastSlash + 1) : query;
  const parentDir = path.dirname(resolved);
  const items = listSubdirectories(parentDir, displayParent, prefix, limit);
  return {
    query: rawQuery,
    resolvedBase: parentDir,
    exactMatch: false,
    items,
  };
}

/**
 * Matches a session ID against a user search query.
 * Returns `0` for exact match (including compact hyphenless UUID),
 * `1` for prefix match, `2` for contiguous substring match, or `null`.
 */
export function matchSessionIdQueryRank(
  sessionId: string,
  rawQuery: string,
): 0 | 1 | 2 | null {
  let s = rawQuery.trim();
  if (
    s.length >= 2 &&
    ((s.startsWith("`") && s.endsWith("`")) ||
      (s.startsWith('"') && s.endsWith('"')) ||
      (s.startsWith("'") && s.endsWith("'")))
  ) {
    s = s.slice(1, -1).trim();
  }
  let hadHashPrefix = false;
  if (s.startsWith("#")) {
    hadHashPrefix = true;
    s = s.slice(1).trim();
  }
  if (!s || /\s/.test(s)) {
    return null;
  }
  const candidate = s.toLowerCase();
  const sid = sessionId.trim().toLowerCase();
  if (!sid) {
    return null;
  }
  if (sid === candidate) {
    return 0;
  }

  const qCompact = candidate.replace(/-/g, "");
  const sidCompact = sid.replace(/-/g, "");
  if (qCompact.length >= 8 && sidCompact === qCompact) {
    return 0;
  }

  const isHexUuid = /^[0-9a-f-]{16,}$/.test(sid);
  const minPrefixLen = hadHashPrefix ? 3 : isHexUuid ? 4 : 3;
  if (candidate.length >= minPrefixLen && sid.startsWith(candidate)) {
    return 1;
  }

  const minSubLen = hadHashPrefix ? 3 : 4;
  if (candidate.length >= minSubLen && sid.includes(candidate)) {
    return 2;
  }
  if (qCompact.length >= 8 && sidCompact.includes(qCompact)) {
    return 2;
  }
  return null;
}

function listSubdirectories(
  dirPath: string,
  displayPrefix: string,
  namePrefix: string,
  limit: number,
): PathCompletionItem[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return [];
  }
  const lowerPrefix = namePrefix.toLowerCase();
  const includeHidden = namePrefix.startsWith(".");
  const items: PathCompletionItem[] = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (!includeHidden && entry.name.startsWith(".")) continue;
    if (lowerPrefix && !entry.name.toLowerCase().startsWith(lowerPrefix)) {
      continue;
    }
    const fullPath = path.join(dirPath, entry.name);
    items.push({
      name: entry.name,
      path: fullPath,
      insertText: `${displayPrefix}${entry.name}`,
      isDirectory: true,
    });
  }

  items.sort((a, b) => a.name.localeCompare(b.name));
  return items.slice(0, limit);
}
