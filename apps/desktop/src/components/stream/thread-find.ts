import { classifyTool, extractToolOutput, stripAnsi } from "../../lib/tool-display.ts";
import { resolveUserStartPrompt } from "../../lib/user-start-display.ts";
import type { ChatMessage, ToolCallItem } from "../../store/session-store.ts";
import {
  buildEffectiveSegments,
  extractUserPromptPreview,
  groupSegmentsIntoDisplayBlocks,
} from "./MessageBody.tsx";

/**
 * One searchable piece of a message. The thread is searched through its data, so
 * rows that are not mounted and blocks that are collapsed are found too.
 */
export interface FindUnit {
  readonly unitId: string;
  /** Disclosure items to open, outermost first, so the text becomes visible. */
  readonly open: readonly string[];
  readonly text: string;
  /** `text` lowercased once for case-insensitive matching. */
  readonly haystack: string;
}

export interface FindMatch {
  readonly messageId: string;
  readonly unitId: string;
  /** Position among the matches of the same unit. */
  readonly ordinal: number;
  readonly open: readonly string[];
}

/** Lowercase without shifting offsets (a few characters grow when lowercased). */
export function foldCase(text: string): string {
  const lower = text.toLowerCase();
  return lower.length === text.length ? lower : text;
}

/** Drop markdown syntax that never shows on screen; fenced code stays as written. */
function visibleMarkdown(source: string): string {
  return source
    .replace(/!?\[([^\]\n]*)\]\([^)\n]*\)/g, "$1")
    .replace(/\*\*([^*\n]+)\*\*/g, "$1")
    .replace(/(?<!`)`([^`\n]+)`(?!`)/g, "$1");
}

function collectStrings(value: unknown, into: string[]): void {
  if (typeof value === "string") into.push(value);
  else if (value && typeof value === "object") {
    for (const child of Object.values(value)) collectStrings(child, into);
  }
}

function toolText(tool: ToolCallItem): string {
  const parts: string[] = [];
  collectStrings(tool.input, parts);
  const output = extractToolOutput(tool.output, classifyTool(tool.name).kind).text;
  if (output) parts.push(output);
  if (tool.error && !output.includes(tool.error)) parts.push(tool.error);
  return parts.join("\n");
}

function buildUnits(message: ChatMessage): readonly FindUnit[] {
  const units: FindUnit[] = [];
  const add = (unitId: string, text: string | undefined, ...open: string[]) => {
    if (text) units.push({ unitId, open, text, haystack: foldCase(text) });
  };
  const id = message.id;

  if (message.role === "user") {
    if (message.source === "system") return units;
    if (message.source === "inbox") {
      const bodies = message.inboxMeta?.items
        ?.map((item) => item.body)
        .filter(Boolean)
        .join("\n");
      add(id, visibleMarkdown(bodies || message.text), `inbox:${id}`);
      return units;
    }
    const start = resolveUserStartPrompt(message);
    if (start?.kind !== "structured") {
      add(id, extractUserPromptPreview(message.text, message), `user:${id}`);
      return units;
    }
    const { display } = start;
    for (const issue of display.issues ?? []) {
      add(`${id}:issue:${issue.key}:title`, issue.title);
      const details = [issue.body, ...(issue.comments ?? []).map((comment) => comment.body)];
      add(
        `${id}:issue:${issue.key}`,
        visibleMarkdown(details.filter(Boolean).join("\n")),
        `start-issue:${id}:${issue.key}`,
      );
    }
    add(`${id}:instructions`, visibleMarkdown(display.instructions?.trim() ?? ""), `start-instructions:${id}`);
    add(`${id}:extra`, display.extraPrompt?.trim());
    // The full prompt repeats the cards above; search it only when there are none.
    if (units.length === 0) add(id, display.promptText ?? message.text, `start-prompt:${id}`);
    return units;
  }

  if (message.userShell) {
    const { command, output, runId } = message.userShell;
    add(id, `${command}\n${stripAnsi(output)}`, `shell:${runId}`);
    return units;
  }
  if (message.status !== "error") {
    if (message.shaken) return units;
    if (message.modelFallback) {
      add(id, message.modelFallback.reason, `fallback:${id}`);
      return units;
    }
    if (message.compaction) {
      const { summary, degraded } = message.compaction;
      if (message.status !== "streaming" && !degraded) {
        add(id, visibleMarkdown(summary ?? ""), `compaction:${id}`);
      }
      return units;
    }
  }

  const blocks = groupSegmentsIntoDisplayBlocks(
    buildEffectiveSegments(message),
    new Map(message.toolCalls.map((tool) => [tool.id, tool])),
    message.status === "streaming",
  );
  for (const block of blocks) {
    if (block.kind === "text") add(block.id, visibleMarkdown(block.text));
    else if (block.kind === "thinking-only") add(block.id, visibleMarkdown(block.text), block.id);
    else {
      const group = `work:${block.id}`;
      for (const entry of block.entries) {
        if (entry.kind === "thinking") add(entry.id, visibleMarkdown(entry.text), group, entry.id);
        else add(entry.id, toolText(entry.tool), group, `tool:${entry.id}`);
      }
    }
  }
  if (message.status === "error") add(`${id}:error`, message.error, `error:${id}`);
  return units;
}

// Messages are replaced, never mutated, so a streaming reply is the only one re-read.
const unitCache = new WeakMap<ChatMessage, readonly FindUnit[]>();

export function findUnits(message: ChatMessage): readonly FindUnit[] {
  let units = unitCache.get(message);
  if (!units) {
    units = buildUnits(message);
    unitCache.set(message, units);
  }
  return units;
}

/** Every occurrence of the literal query, oldest first. */
export function findMatches(messages: readonly ChatMessage[], query: string): readonly FindMatch[] {
  const needle = foldCase(query);
  const matches: FindMatch[] = [];
  if (!needle.trim()) return matches;
  for (const message of messages) {
    for (const { unitId, open, haystack } of findUnits(message)) {
      let ordinal = 0;
      for (
        let at = haystack.indexOf(needle);
        at !== -1;
        at = haystack.indexOf(needle, at + needle.length)
      ) {
        matches.push({ messageId: message.id, unitId, ordinal: ordinal++, open });
      }
    }
  }
  return matches;
}

export function indexOfMatch(matches: readonly FindMatch[], target: FindMatch | null): number {
  if (!target) return -1;
  return matches.findIndex(
    (match) =>
      match.ordinal === target.ordinal &&
      match.unitId === target.unitId &&
      match.messageId === target.messageId,
  );
}

/** Neighbouring match index, wrapping around both ends. */
export function stepMatch(total: number, index: number, direction: 1 | -1): number {
  if (total === 0) return -1;
  if (index < 0) return direction === 1 ? 0 : total - 1;
  return (index + direction + total) % total;
}

/** Where a new search starts: the first match from the reader's position on, else the newest. */
export function initialMatch(
  messages: readonly ChatMessage[],
  matches: readonly FindMatch[],
  fromMessage: number,
): FindMatch | null {
  const below = new Set(messages.slice(Math.max(0, fromMessage)).map((message) => message.id));
  return matches.find((match) => below.has(match.messageId)) ?? matches.at(-1) ?? null;
}
