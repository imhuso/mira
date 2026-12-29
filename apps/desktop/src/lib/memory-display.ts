import { i18n } from "../i18n/index.ts";

export interface PresentedMemoryItem {
  readonly content: string;
  readonly context?: string;
  readonly category?: string;
  readonly tags?: readonly string[];
}

export interface PresentedMemoryRetainData {
  readonly items: readonly PresentedMemoryItem[];
  readonly count: number;
  readonly scope?: "project" | "global";
  readonly isRunning: boolean;
}

function isRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

function pickNonEmptyString(
  obj: Record<string, unknown>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const v = obj[key];
    if (typeof v === "string") {
      const trimmed = v.trim();
      if (trimmed) return trimmed;
    }
  }
  return undefined;
}

function parseTags(raw: unknown): readonly string[] | undefined {
  if (Array.isArray(raw)) {
    const out = raw
      .filter((x): x is string => typeof x === "string")
      .map((x) => x.trim())
      .filter(Boolean);
    return out.length > 0 ? out : undefined;
  }
  if (typeof raw === "string") {
    const out = raw
      .split(/[,，]/)
      .map((x) => x.trim())
      .filter(Boolean);
    return out.length > 0 ? out : undefined;
  }
  return undefined;
}

function normalizeScope(raw: unknown): "project" | "global" | undefined {
  if (typeof raw !== "string") return undefined;
  const lower = raw.trim().toLowerCase();
  if (lower === "project" || lower === "global") return lower;
  return undefined;
}

export function isMemoryRetainToolName(name: string): boolean {
  const lower = name.trim().toLowerCase();
  if (
    lower === "retain" ||
    lower === "memory_retain" ||
    lower === "memory.retain" ||
    lower === "save_memory"
  ) {
    return true;
  }
  if (lower.endsWith("__retain") || lower.endsWith(":retain") || lower.endsWith(".retain")) {
    return true;
  }
  return false;
}

function extractCountFromOutput(output: unknown): number | null {
  let text = "";
  if (typeof output === "string") {
    text = output;
  } else if (isRecord(output)) {
    if (typeof output.text === "string") {
      text = output.text;
    } else if (Array.isArray(output.content)) {
      text = output.content
        .map((c) => (isRecord(c) && typeof c.text === "string" ? c.text : ""))
        .join("\n");
    }
  }
  if (!text) return null;
  const m =
    /已保存\s*(\d+)\s*条/.exec(text) ??
    /retained\s*(\d+)\s*memory/i.exec(text) ??
    /saved\s*(\d+)\s*memor/i.exec(text);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) && n > 0 ? n : null;
}

export function extractMemoryRetainData(
  toolName: string,
  input: unknown,
  output: unknown,
  isRunning = false,
): PresentedMemoryRetainData | null {
  if (!isMemoryRetainToolName(toolName)) return null;

  const items: PresentedMemoryItem[] = [];
  let scope: "project" | "global" | undefined;

  if (isRecord(input)) {
    scope = normalizeScope(input.scope);
    const sharedCategory = pickNonEmptyString(input, ["category", "type"]);
    const sharedTags = parseTags(input.tags);

    if (Array.isArray(input.items)) {
      for (const raw of input.items) {
        if (typeof raw === "string") {
          const trimmed = raw.trim();
          if (trimmed) {
            items.push({
              content: trimmed,
              ...(sharedCategory ? { category: sharedCategory } : {}),
              ...(sharedTags ? { tags: sharedTags } : {}),
            });
          }
          continue;
        }
        if (!isRecord(raw)) continue;
        const content = pickNonEmptyString(raw, [
          "content",
          "text",
          "summary",
          "memory",
          "title",
        ]);
        if (!content) continue;
        const context = pickNonEmptyString(raw, ["context", "reason", "source"]);
        const category = pickNonEmptyString(raw, ["category", "type"]) ?? sharedCategory;
        const tags = parseTags(raw.tags) ?? sharedTags;
        items.push({
          content,
          ...(context ? { context } : {}),
          ...(category ? { category } : {}),
          ...(tags ? { tags } : {}),
        });
      }
    } else {
      const content = pickNonEmptyString(input, [
        "content",
        "memory",
        "summary",
        "text",
        "title",
      ]);
      if (content) {
        const context = pickNonEmptyString(input, ["context", "reason", "source"]);
        items.push({
          content,
          ...(context ? { context } : {}),
          ...(sharedCategory ? { category: sharedCategory } : {}),
          ...(sharedTags ? { tags: sharedTags } : {}),
        });
      }
    }
  }

  const outputCount = extractCountFromOutput(output);
  const count = items.length > 0 ? items.length : (outputCount ?? 0);

  if (items.length === 0 && count === 0) {
    return null;
  }

  return {
    items,
    count,
    ...(scope ? { scope } : {}),
    isRunning,
  };
}

export function formatMemoryRetainPreview(
  data: PresentedMemoryRetainData,
  locale: string,
  maxChars = 72,
): string {
  const first = data.items[0]?.content.replace(/\s+/g, " ").trim() ?? "";
  const clipped =
    first.length > maxChars ? `${first.slice(0, maxChars - 1).trimEnd()}…` : first;
  const t = i18n.getFixedT(locale || i18n.language || "en");
  if (!clipped) {
    return t("stream.memoryRetain.countOnly", { count: data.count });
  }
  if (data.count <= 1) {
    return clipped;
  }
  return t("stream.memoryRetain.countWithPreview", {
    count: data.count,
    preview: clipped,
  });
}
