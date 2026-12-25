import type { ChatMessage } from "../store/session-store.ts";
import { userPromptCleanText } from "./user-start-display.ts";

export interface TurnAnchor {
  /** 0-based turn index among user turns in the session. */
  readonly turnIndex: number;
  /** Index of the user message inside `messages`. */
  readonly messageIndex: number;
  readonly messageId: string;
  /** Single-line sanitized prompt preview for tooltip display. */
  readonly preview: string;
}

export type DotScale = "md" | "sm" | "xs";

export interface VisibleTurnDot {
  readonly turn: TurnAnchor;
  readonly active: boolean;
  readonly scale: DotScale;
}

const MAX_PREVIEW_CHARS = 56;
export const DEFAULT_MAX_VISIBLE_DOTS = 15;
const TOP_SNAP_PX = 16;
const BOTTOM_SNAP_PX = 28;
const READING_LINE_RATIO = 0.35;

/** Sanitize multi-line user prompt text into a compact single-line preview. */
export function summarizeTurnPrompt(raw: string, maxChars = MAX_PREVIEW_CHARS): string {
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (!collapsed) return "";
  const glyphs = Array.from(collapsed);
  if (glyphs.length <= maxChars) return collapsed;
  return `${glyphs.slice(0, maxChars).join("").trimEnd()}…`;
}

/** Extract ordered user-turn anchors from a session's message array. */
export function extractTurnAnchors(messages: readonly ChatMessage[]): readonly TurnAnchor[] {
  const turns: TurnAnchor[] = [];
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (msg?.role !== "user") continue;
    turns.push({
      turnIndex: turns.length,
      messageIndex: i,
      messageId: msg.id,
      preview: summarizeTurnPrompt(userPromptCleanText(msg)),
    });
  }
  return turns;
}

/**
 * Resolve which turn index is currently active based on scroll metrics and
 * each turn's vertical start offset in the virtualized message list.
 */
export function resolveActiveTurnIndex(params: {
  readonly turnOffsets: readonly number[];
  readonly scrollTop: number;
  readonly clientHeight: number;
  readonly scrollHeight: number;
}): number {
  const { turnOffsets, scrollTop, clientHeight, scrollHeight } = params;
  const count = turnOffsets.length;
  if (count === 0) return -1;
  if (count === 1) return 0;

  const maxScroll = Math.max(0, scrollHeight - clientHeight);
  // Entire multi-turn thread fits in viewport without scrolling -> latest turn active.
  if (maxScroll <= 8) {
    return count - 1;
  }
  if (scrollTop <= TOP_SNAP_PX) {
    return 0;
  }
  // At bottom of scroll container -> highlight the final turn (matches Antigravity).
  if (maxScroll - scrollTop <= BOTTOM_SNAP_PX) {
    return count - 1;
  }

  const anchorY = scrollTop + clientHeight * READING_LINE_RATIO;
  let active = 0;
  for (let i = 0; i < count; i++) {
    if ((turnOffsets[i] ?? 0) <= anchorY) {
      active = i;
    } else {
      break;
    }
  }
  return active;
}

/**
 * Compute the visible dot slice for the turn rail.
 * When `turns.length <= maxVisible`, every turn renders 1:1 at normal scale.
 * For very long threads, a sliding window centered on `activeTurnIndex` keeps
 * the rail compact and scales down clipped boundary dots as a continuation cue.
 */
export function computeVisibleTurnDots(
  turns: readonly TurnAnchor[],
  activeTurnIndex: number,
  maxVisible = DEFAULT_MAX_VISIBLE_DOTS,
): readonly VisibleTurnDot[] {
  const total = turns.length;
  if (total === 0) return [];
  const safeMax = Math.max(5, maxVisible);
  const clampedActive = Math.max(0, Math.min(total - 1, activeTurnIndex));

  if (total <= safeMax) {
    return turns.map((turn, idx) => ({
      turn,
      active: idx === clampedActive,
      scale: "md",
    }));
  }

  const half = Math.floor(safeMax / 2);
  const start = Math.max(0, Math.min(total - safeMax, clampedActive - half));
  const end = start + safeMax;
  const hasMoreAbove = start > 0;
  const hasMoreBelow = end < total;

  const result: VisibleTurnDot[] = [];
  for (let idx = start; idx < end; idx++) {
    const turn = turns[idx]!;
    const isActive = idx === clampedActive;
    let scale: DotScale = "md";
    if (!isActive) {
      if (hasMoreAbove && idx === start) {
        scale = "xs";
      } else if (hasMoreAbove && idx === start + 1) {
        scale = "sm";
      } else if (hasMoreBelow && idx === end - 1) {
        scale = "xs";
      } else if (hasMoreBelow && idx === end - 2) {
        scale = "sm";
      }
    }
    result.push({ turn, active: isActive, scale });
  }
  return result;
}
