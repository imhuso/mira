/**
 * A subagent's full `yield` payload stays in its agent record; only the copy
 * handed to the lead (inbox result, `wait` reply) is trimmed to `team.watch.replyMaxChars`
 * and points back at `agent://<id>` for the rest. Nothing is written to disk.
 */

const PRIORITY_TEXT_KEYS = ["summary", "result", "output", "message", "error"] as const;
const META_KEYS = new Set(["truncated", "fullResult", "originalChars", "omittedItems"]);
const INFORMAL_DELIVERY_LINE_RE = /^_?\(?\s*Informal delivery\b[^)\n]*\)?_?$/i;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function serializeYieldText(data: unknown): string {
  if (typeof data === "string") return data;
  try {
    return JSON.stringify(data) ?? String(data);
  } catch {
    return String(data);
  }
}

function trimString(value: string, maxStrLen: number): string {
  if (maxStrLen <= 0) return "";
  if (value.length <= maxStrLen) return value;
  if (maxStrLen === 1) return "…";
  return `${value.slice(0, maxStrLen - 1)}…`;
}

function mergeOmittedItems(
  base: Record<string, number>,
  extra: Record<string, number>,
): Record<string, number> {
  const out: Record<string, number> = { ...base };
  for (const [k, v] of Object.entries(extra)) {
    if (typeof v === "number" && Number.isFinite(v) && v > 0) {
      out[k] = (out[k] ?? 0) + v;
    }
  }
  return out;
}

function extractExistingMeta(
  data: unknown,
  fallbackOriginalChars?: number,
): {
  readonly fullResult?: string;
  readonly originalChars?: number;
  readonly omittedItems: Record<string, number>;
} {
  if (!isPlainObject(data)) {
    return {
      ...(fallbackOriginalChars !== undefined ? { originalChars: fallbackOriginalChars } : {}),
      omittedItems: {},
    };
  }
  const fullResult = typeof data.fullResult === "string" ? data.fullResult : undefined;
  const originalChars =
    typeof data.originalChars === "number" && Number.isFinite(data.originalChars)
      ? data.originalChars
      : fallbackOriginalChars;
  const omittedItems: Record<string, number> = {};
  if (isPlainObject(data.omittedItems)) {
    for (const [k, v] of Object.entries(data.omittedItems)) {
      if (typeof v === "number" && Number.isFinite(v) && v > 0) {
        omittedItems[k] = v;
      }
    }
  }
  return {
    ...(fullResult !== undefined ? { fullResult } : {}),
    ...(originalChars !== undefined ? { originalChars } : {}),
    omittedItems,
  };
}

function trimValueAtLimits(
  value: unknown,
  maxNonPriorityStrLen: number,
  maxArrayLen: number,
  maxDepth: number,
  depth: number,
  omitted: Record<string, number>,
  fieldKey?: string,
): unknown {
  if (typeof value === "string") {
    return trimString(value, maxNonPriorityStrLen);
  }
  if (Array.isArray(value)) {
    if (depth >= maxDepth) {
      if (value.length > 0 && fieldKey) {
        omitted[fieldKey] = (omitted[fieldKey] ?? 0) + value.length;
      }
      return undefined;
    }
    const keep = Math.max(0, maxArrayLen);
    if (value.length > keep && fieldKey) {
      omitted[fieldKey] = (omitted[fieldKey] ?? 0) + (value.length - keep);
    }
    const items: unknown[] = [];
    for (const item of value.slice(0, keep)) {
      const trimmedItem = trimValueAtLimits(
        item,
        maxNonPriorityStrLen,
        maxArrayLen,
        maxDepth,
        depth + 1,
        omitted,
        fieldKey,
      );
      if (trimmedItem !== undefined) {
        items.push(trimmedItem);
      }
    }
    return items.length > 0 ? items : undefined;
  }
  if (isPlainObject(value)) {
    if (depth >= maxDepth) {
      const kept: Record<string, unknown> = {};
      for (const key of PRIORITY_TEXT_KEYS) {
        if (typeof value[key] === "string") {
          kept[key] = trimString(value[key] as string, maxNonPriorityStrLen);
        }
      }
      return Object.keys(kept).length > 0 ? kept : undefined;
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (depth === 0 && (META_KEYS.has(k) || PRIORITY_TEXT_KEYS.includes(k as (typeof PRIORITY_TEXT_KEYS)[number]))) {
        continue;
      }
      const next = trimValueAtLimits(
        v,
        maxNonPriorityStrLen,
        maxArrayLen,
        maxDepth,
        depth + 1,
        omitted,
        depth === 0 ? k : fieldKey,
      );
      if (next !== undefined) {
        out[k] = next;
      }
    }
    return Object.keys(out).length > 0 ? out : undefined;
  }
  return value;
}

/**
 * Cuts `value` so that its JSON-escaped representation (without surrounding quotes)
 * fits within `maxEscapedLen` characters, without splitting UTF-16 surrogate pairs.
 */
function trimStringToEscapedJsonLength(value: string, maxEscapedLen: number): string {
  if (maxEscapedLen <= 0 || value.length === 0) return "";
  const fullEscapedLen = JSON.stringify(value).length - 2;
  if (fullEscapedLen <= maxEscapedLen) return value;
  if (maxEscapedLen === 1) return "…";

  // Binary search the largest raw prefix length `mid` such that `value.slice(0, mid) + "…"`
  // fits in `maxEscapedLen` escaped characters.
  const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;
  let lo = 0;
  let hi = value.length;
  let best = "";
  while (lo <= hi) {
    let mid = (lo + hi) >> 1;
    // Never cut between a high and low surrogate.
    if (mid > 0 && mid < value.length && isLowSurrogate(value.charCodeAt(mid))) {
      mid -= 1;
    }
    const candidate = `${value.slice(0, mid)}…`;
    const escapedLen = JSON.stringify(candidate).length - 2;
    if (escapedLen <= maxEscapedLen) {
      best = candidate;
      lo = ((lo + hi) >> 1) + 1;
    } else {
      hi = ((lo + hi) >> 1) - 1;
    }
  }
  return best;
}

function attachPriorityTextFields(
  base: Record<string, unknown>,
  content: Record<string, unknown>,
  meta: Record<string, unknown>,
  safeBudget: number,
): Record<string, unknown> {
  const priorityEntries = PRIORITY_TEXT_KEYS.filter((k) => typeof base[k] === "string").map(
    (k) => [k, base[k] as string] as const,
  );
  if (priorityEntries.length === 0) {
    return { ...content, ...meta };
  }

  // First try keeping all priority text fields untruncated.
  const fullCandidate: Record<string, unknown> = { ...content, ...meta };
  for (const [k, v] of priorityEntries) {
    fullCandidate[k] = v;
  }
  if (serializeYieldText(fullCandidate).length <= safeBudget) {
    return fullCandidate;
  }

  // Fair-share allocation across non-empty priority fields so the first one cannot
  // starve the others when there is room. Any unused share flows to subsequent fields.
  const result: Record<string, unknown> = { ...content, ...meta };
  const nonEmptyEntries: Array<readonly [string, string]> = [];
  for (const entry of priorityEntries) {
    if (entry[1].length === 0) {
      result[entry[0]] = "";
    } else {
      nonEmptyEntries.push(entry);
    }
  }

  let remainingNonEmpty = nonEmptyEntries.length;
  for (const [k, v] of nonEmptyEntries) {
    const emptyFieldOverhead = serializeYieldText({ ...result, [k]: "" }).length;
    const availEscaped = Math.max(0, safeBudget - emptyFieldOverhead);
    if (availEscaped <= 0) {
      remainingNonEmpty -= 1;
      continue;
    }
    const share = remainingNonEmpty > 1 ? Math.floor(availEscaped / remainingNonEmpty) : availEscaped;
    const fullEscapedLen = JSON.stringify(v).length - 2;
    const limit = Math.min(availEscaped, fullEscapedLen <= share ? fullEscapedLen : share);
    const trimmed = trimStringToEscapedJsonLength(v, limit);
    if (trimmed.length > 0) {
      result[k] = trimmed;
    }
    remainingNonEmpty -= 1;
  }
  return result;
}

/**
 * Structurally trims a JSON value to fit within `budget` characters while keeping it
 * valid JSON. Preserves `truncated`, `fullResult`, `originalChars` (first value), and
 * sums `omittedItems`. Shortens arrays and nested values first, then gives priority
 * text fields (`summary`, `result`, `output`, `message`, `error`) all remaining budget.
 */
export function trimJsonValueStructurally(
  data: unknown,
  budget: number,
  extraMeta: Record<string, unknown> = {},
): Record<string, unknown> {
  const safeBudget = Math.max(0, Math.floor(budget));
  const fits = (obj: Record<string, unknown>): boolean =>
    serializeYieldText(obj).length <= safeBudget;

  const existingMeta = extractExistingMeta(
    data,
    typeof extraMeta.originalChars === "number" ? extraMeta.originalChars : undefined,
  );
  const baseMeta: Record<string, unknown> = {
    ...extraMeta,
    truncated: true,
    ...(existingMeta.fullResult !== undefined ? { fullResult: existingMeta.fullResult } : {}),
    ...(existingMeta.originalChars !== undefined
      ? { originalChars: existingMeta.originalChars }
      : {}),
  };

  const base: Record<string, unknown> = isPlainObject(data)
    ? data
    : Array.isArray(data)
      ? { items: data }
      : { summary: serializeYieldText(data) };

  // Reserve half of the budget left after metadata for non-empty priority text fields.
  const nonEmptyPriorityEntries = PRIORITY_TEXT_KEYS.filter(
    (k) => typeof base[k] === "string" && (base[k] as string).length > 0,
  ).map((k) => [k, base[k] as string] as const);
  const primaryPriorityKey = nonEmptyPriorityEntries[0]?.[0];
  const metaOverhead = serializeYieldText(baseMeta).length;
  const reservedPriorityBudget = Math.floor(Math.max(0, safeBudget - metaOverhead) * 0.5);
  const totalPriorityEscapedNeed = nonEmptyPriorityEntries.reduce(
    (sum, [k, v]) => sum + k.length + 4 + (JSON.stringify(v).length - 2),
    0,
  );
  const requiredPriorityEscaped = Math.min(reservedPriorityBudget, totalPriorityEscapedNeed);

  // Shorten arrays & nested values until priority text fields get at least their reserved share.
  const schedules: Array<{ nonPriStr: number; arr: number; depth: number }> = [
    { nonPriStr: 160, arr: 20, depth: 5 },
    { nonPriStr: 120, arr: 10, depth: 4 },
    { nonPriStr: 80, arr: 5, depth: 3 },
    { nonPriStr: 48, arr: 3, depth: 2 },
    { nonPriStr: 32, arr: 1, depth: 1 },
    { nonPriStr: 16, arr: 0, depth: 1 },
  ];

  for (const step of schedules) {
    const newlyOmitted: Record<string, number> = {};
    const trimmedContent =
      (trimValueAtLimits(
        base,
        step.nonPriStr,
        step.arr,
        step.depth,
        0,
        newlyOmitted,
      ) as Record<string, unknown> | undefined) ?? {};
    const omitted = mergeOmittedItems(existingMeta.omittedItems, newlyOmitted);
    const meta: Record<string, unknown> = {
      ...baseMeta,
      ...(Object.keys(omitted).length > 0 ? { omittedItems: omitted } : {}),
    };
    const candidate = attachPriorityTextFields(base, trimmedContent, meta, safeBudget);
    if (!fits(candidate)) continue;
    if (primaryPriorityKey && Object.keys(trimmedContent).length > 0) {
      if (typeof candidate[primaryPriorityKey] !== "string" || !(candidate[primaryPriorityKey] as string).length) {
        continue;
      }
      const allWhole = nonEmptyPriorityEntries.every(([k, v]) => candidate[k] === v);
      if (!allWhole) {
        const givenEscaped = nonEmptyPriorityEntries.reduce((sum, [k]) => {
          const val = candidate[k];
          return typeof val === "string" && val.length > 0
            ? sum + k.length + 4 + (JSON.stringify(val).length - 2)
            : sum;
        }, 0);
        if (givenEscaped < requiredPriorityEscaped) {
          continue;
        }
      }
    }
    return candidate;
  }

  // Last resort: drop all non-priority fields and give remaining budget to priority text fields.
  const droppedOmitted: Record<string, number> = {};
  for (const [k, v] of Object.entries(base)) {
    if (META_KEYS.has(k) || PRIORITY_TEXT_KEYS.includes(k as (typeof PRIORITY_TEXT_KEYS)[number])) {
      continue;
    }
    if (Array.isArray(v) && v.length > 0) {
      droppedOmitted[k] = v.length;
    }
  }
  const finalOmitted = mergeOmittedItems(existingMeta.omittedItems, droppedOmitted);
  const finalMeta: Record<string, unknown> = {
    ...baseMeta,
    ...(Object.keys(finalOmitted).length > 0 ? { omittedItems: finalOmitted } : {}),
  };
  const priorityOnly = attachPriorityTextFields(base, {}, finalMeta, safeBudget);
  if (fits(priorityOnly)) return priorityOnly;

  // Tiny budget fallback: always return a valid plain object with metadata.
  return { ...finalMeta };
}

/**
 * Lead-facing view of a yield payload: unchanged when within `budget`, otherwise a
 * structure-preserving trim that always returns a valid plain object.
 * Over-budget views carry `truncated`, `fullResult` (`agent://<id>`) and `originalChars`.
 */
export function yieldDeliveryView(
  data: unknown,
  budget: number | undefined,
  agentId: string,
): unknown {
  if (budget === undefined || budget <= 0 || data === undefined) return data;
  const serialized = serializeYieldText(data);
  const originalChars = serialized.length;
  if (originalChars <= budget) return data;

  const meta = { truncated: true, fullResult: `agent://${agentId}`, originalChars };
  return trimJsonValueStructurally(data, budget, meta);
}

/**
 * Truncates an inbox item body to `limit` characters. Recognizes raw JSON, fenced JSON
 * blocks, fenced JSON followed by Markdown, and a leading "Informal delivery" line.
 * Keeps JSON parseable and preserves `originalChars` when the body was already trimmed.
 */
export function trimBodyStructurally(
  body: string,
  limit: number,
): { readonly text: string; readonly truncated: boolean; readonly originalChars: number } {
  const originalChars = body.length;
  if (originalChars <= limit) {
    return { text: body, truncated: false, originalChars };
  }

  let prefix = "";
  let rest = body.trim();
  const firstNewline = rest.indexOf("\n");
  if (firstNewline > 0) {
    const firstLine = rest.slice(0, firstNewline).trim();
    if (INFORMAL_DELIVERY_LINE_RE.test(firstLine)) {
      prefix = `${firstLine}\n\n`;
      rest = rest.slice(firstNewline + 1).trim();
    }
  }

  const fenceMatch = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```([\s\S]*)$/i.exec(rest);
  if (fenceMatch) {
    const jsonCandidate = fenceMatch[1]!.trim();
    const trailing = fenceMatch[2]!.trim();
    if (jsonCandidate.startsWith("{") || jsonCandidate.startsWith("[")) {
      try {
        const parsed: unknown = JSON.parse(jsonCandidate);
        const fenceOverhead = prefix.length + 12; // ```json\n ... \n```
        const trailingKeep = trailing
          ? Math.min(trailing.length, Math.max(0, Math.floor((limit - fenceOverhead) * 0.2)))
          : 0;
        const innerLimit = Math.max(0, limit - fenceOverhead - (trailingKeep > 0 ? trailingKeep + 2 : 0));
        const reduced = trimJsonValueStructurally(parsed, innerLimit, {
          truncated: true,
          originalChars,
        });
        const preservedOriginalChars =
          typeof reduced.originalChars === "number" && Number.isFinite(reduced.originalChars)
            ? reduced.originalChars
            : originalChars;
        const jsonText = JSON.stringify(reduced);
        const tailText = trailingKeep > 0 ? `\n\n${trailing.slice(0, trailingKeep).trimEnd()}` : "";
        return {
          text: `${prefix}\`\`\`json\n${jsonText}\n\`\`\`${tailText}`,
          truncated: true,
          originalChars: preservedOriginalChars,
        };
      } catch {
        // Not valid JSON; fall through to prose trimming.
      }
    }
  } else if (rest.startsWith("{") || rest.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(rest);
      const innerLimit = Math.max(0, limit - prefix.length);
      const reduced = trimJsonValueStructurally(parsed, innerLimit, {
        truncated: true,
        originalChars,
      });
      const preservedOriginalChars =
        typeof reduced.originalChars === "number" && Number.isFinite(reduced.originalChars)
          ? reduced.originalChars
          : originalChars;
      return {
        text: `${prefix}${JSON.stringify(reduced)}`,
        truncated: true,
        originalChars: preservedOriginalChars,
      };
    } catch {
      // Not valid JSON; fall through to prose trimming.
    }
  }

  return {
    text: body.slice(0, limit).trimEnd(),
    truncated: true,
    originalChars,
  };
}
