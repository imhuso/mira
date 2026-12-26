import type { StatusItem } from "@mira/ui-api";
import {
  parseGitStatusDisplay,
  parseInlineUsageSegments,
} from "../components/status-line/status-line-display.ts";

/**
 * Status item IDs already surfaced in the Desktop Composer toolbar or Header
 * so they are never duplicated in the Desktop session status line.
 * Core `status.get` / `mira status show` CLI still emits them for headless use.
 */
export const DESKTOP_DUPLICATE_STATUS_IDS: ReadonlySet<string> = new Set([
  "power.sleep", // Header: PowerQuickControl
  "session.model", // Composer toolbar: ModelPicker + ThinkingEffortPicker
  "session.permission", // Composer toolbar: PermissionPicker
  "unattended.mode", // Header: HostingControl
]);

export function isDesktopDuplicateStatusId(id: string): boolean {
  return DESKTOP_DUPLICATE_STATUS_IDS.has(id);
}

export const COMPACT_BRANCH_THRESHOLD = 540;
export const HIDE_CONTEXT_BAR_THRESHOLD = 380;

const OUTER_CHROME_WIDTH = 20;
const PRESET_CONTROL_WIDTH = 29;
const OVERFLOW_PILL_WIDTH = 32;
const CONTEXT_BAR_MIN_WIDTH = 80;
const CONTEXT_TEXT_ONLY_WIDTH = 44;
const SEPARATOR_WIDTH = 8;
const BASE_ITEM_CHROME = 24;
const CJK_CHAR_RE = /[\u2e80-\u9fff\u3000-\u303f\uff00-\uffef]/;
const NARROW_CHAR_RE = /[\s.,:;|·!¡'’`"()[\]{}/\\-]/;

function estimateTextWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    if (CJK_CHAR_RE.test(ch)) {
      width += 11.5;
    } else if (NARROW_CHAR_RE.test(ch)) {
      width += 4;
    } else {
      width += 6.1;
    }
  }
  return Math.ceil(width);
}

/**
 * Deterministic pixel width estimate for a rendered status item.
 * Slightly conservative so items fold into `+N` before any clipping occurs.
 */
export function estimateStatusItemWidth(
  item: StatusItem,
  opts: { readonly compactBranch: boolean },
): number {
  if (item.id === "git.branch") {
    const parsed = parseGitStatusDisplay(item.text, item.icon);
    const branchCap = opts.compactBranch ? 84 : 124;
    const branchWidth = Math.min(
      branchCap,
      estimateTextWidth(parsed.branchName),
    );
    let metaWidth = 0;
    for (const tok of parsed.syncTokens) {
      metaWidth += 4 + estimateTextWidth(tok);
    }
    if (parsed.dirtyTotal > 0) {
      // `·` + `<FileDiff /> N changed`
      metaWidth += 48 + estimateTextWidth(String(parsed.dirtyTotal));
    } else if (parsed.hasGenericDirty) {
      metaWidth += 54;
    }
    const wtWidth = parsed.isWorktree ? 98 : 22;
    return BASE_ITEM_CHROME + branchWidth + metaWidth + wtWidth;
  }

  if (item.id === "session.cache") {
    return 26 + estimateTextWidth(item.text);
  }

  if (item.id === "session.usage") {
    const usage = parseInlineUsageSegments(item.text);
    const capsulePadding = usage.windows.length * 10;
    const rawTextWidth = estimateTextWidth(item.text) + capsulePadding;
    return BASE_ITEM_CHROME + Math.min(184, rawTextWidth);
  }

  const rawTextWidth = estimateTextWidth(item.text);
  const cappedTextWidth =
    !item.id.startsWith("session.") &&
    !item.id.startsWith("git.") &&
    !item.id.startsWith("runtime.") &&
    !item.id.startsWith("team.") &&
    !item.id.startsWith("bash.")
      ? Math.min(144, rawTextWidth)
      : Math.min(168, rawTextWidth);

  return BASE_ITEM_CHROME + cappedTextWidth;
}

function effectivePriority(item: StatusItem): number {
  let score = item.priority;
  if (item.tone === "danger") score += 1000;
  else if (item.tone === "warning") score += 500;
  return score;
}

export interface StatusLineLayoutInput {
  readonly items: readonly StatusItem[];
  readonly containerWidth: number;
  readonly headerShowsRuntimeBadge?: boolean;
}

export interface StatusLineLayoutResult {
  readonly leftItems: readonly StatusItem[];
  readonly centerItems: readonly StatusItem[];
  readonly rightItems: readonly StatusItem[];
  readonly overflowItems: readonly StatusItem[];
  readonly hideContextBar: boolean;
  readonly compactBranch: boolean;
}

/**
 * Computes which status items fit cleanly in the available width without
 * clipping or crushing the center context bar. Items that do not fit are
 * returned in `overflowItems` so full-mode users can inspect and click them
 * via the `+N` overflow popover.
 */
export function computeStatusLineLayout(
  input: StatusLineLayoutInput,
): StatusLineLayoutResult {
  const width = input.containerWidth > 0 ? input.containerWidth : 840;
  const hideContextBar = width < HIDE_CONTEXT_BAR_THRESHOLD;
  const compactBranch = width < COMPACT_BRANCH_THRESHOLD;

  const filtered = input.items.filter((item) => {
    if (DESKTOP_DUPLICATE_STATUS_IDS.has(item.id)) return false;
    if (
      input.headerShowsRuntimeBadge &&
      item.id === "runtime.current" &&
      item.tone !== "danger"
    ) {
      return false;
    }
    return true;
  });

  const rawLeft = filtered.filter((it) => it.group === "left");
  const rawCenter = filtered.filter((it) => it.group === "center");
  const rawRight = filtered.filter((it) => it.group === "right");

  const centerReserved =
    rawCenter.length > 0
      ? hideContextBar
        ? CONTEXT_TEXT_ONLY_WIDTH
        : CONTEXT_BAR_MIN_WIDTH
      : 0;
  const baseAvailable = Math.max(
    0,
    width - OUTER_CHROME_WIDTH - PRESET_CONTROL_WIDTH - centerReserved,
  );

  const widthById = new Map<string, number>();
  const measure = (item: StatusItem) => {
    let w = widthById.get(item.id);
    if (w === undefined) {
      w = estimateStatusItemWidth(item, { compactBranch });
      widthById.set(item.id, w);
    }
    return w;
  };

  const groupTotalWidth = (list: readonly StatusItem[]) => {
    if (list.length === 0) return 0;
    let sum = 0;
    for (let i = 0; i < list.length; i++) {
      if (i > 0) sum += SEPARATOR_WIDTH;
      sum += measure(list[i]!);
    }
    return sum;
  };

  const totalSideWidth = groupTotalWidth(rawLeft) + groupTotalWidth(rawRight);
  if (totalSideWidth <= baseAvailable) {
    return {
      leftItems: rawLeft,
      centerItems: rawCenter,
      rightItems: rawRight,
      overflowItems: [],
      hideContextBar,
      compactBranch,
    };
  }

  // Reserve room for the `+N` overflow pill and greedily admit highest-priority items.
  const budget = Math.max(0, baseAvailable - OVERFLOW_PILL_WIDTH);
  const candidates = [...rawLeft, ...rawRight].map((item, originalIndex) => ({
    item,
    originalIndex,
    rank: effectivePriority(item),
  }));
  candidates.sort((a, b) => {
    if (b.rank !== a.rank) return b.rank - a.rank;
    return a.originalIndex - b.originalIndex;
  });

  const admitted = new Set<string>();
  let used = 0;
  let leftCount = 0;
  let rightCount = 0;

  for (const { item } of candidates) {
    const isLeft = item.group === "left";
    const needsSep = isLeft ? leftCount > 0 : rightCount > 0;
    const cost = measure(item) + (needsSep ? SEPARATOR_WIDTH : 0);
    if (used + cost <= budget) {
      admitted.add(item.id);
      used += cost;
      if (isLeft) leftCount++;
      else rightCount++;
    }
  }

  const leftItems = rawLeft.filter((it) => admitted.has(it.id));
  const rightItems = rawRight.filter((it) => admitted.has(it.id));
  const overflowItems = [
    ...rawLeft.filter((it) => !admitted.has(it.id)),
    ...rawRight.filter((it) => !admitted.has(it.id)),
  ];

  return {
    leftItems,
    centerItems: rawCenter,
    rightItems,
    overflowItems,
    hideContextBar,
    compactBranch,
  };
}
