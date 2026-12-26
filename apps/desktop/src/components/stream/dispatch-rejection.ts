import type { TFunction } from "i18next";
import { extractErrorMessage, humanizeError } from "../../lib/humanize-error.ts";
import { extractToolOutput } from "../../lib/tool-display.ts";
import type { ToolCallItem } from "../../store/session-store.ts";
import { buildAgentBatchEntries, parseTaskToolOutput } from "./AgentBatchCard.tsx";

export interface DispatchRejection {
  /** One-line conclusion, always visible; empty when the call left no text at all. */
  readonly summary: string;
  /** Remaining explanation, shown on expand. */
  readonly detail: string;
  /** Complete original text, for copying. */
  readonly full: string;
  /** `detail` is raw technical text and must stay collapsed by default. */
  readonly technical: boolean;
}

/** Raw crashes and transport failures, as opposed to a refusal written for people. */
const TECHNICAL_RE =
  /^\s*[{[<]|\n\s+at\s+\S+|^(?:[A-Z]\w+(?:Error|Exception)|MCP error|HTTP\s*\d|[1-5]\d{2}\b)|\bE(?:CONN|NOTFOUND|TIMEDOUT|PIPE)|^(?:fetch failed|socket hang up|tool failed)/;

/**
 * Reads why a `task` call was refused before any teammate existed. Plain-string and
 * `{ content: [...] }` outputs, live or replayed, give the same result. Undefined when
 * the call succeeded, was interrupted, or did create a teammate.
 */
export function resolveDispatchRejection(
  tool: ToolCallItem,
  t: TFunction,
): DispatchRejection | undefined {
  if (tool.name.trim().toLowerCase() !== "task") return undefined;
  if (tool.status !== "error" && tool.status !== "done") return undefined;
  if (buildAgentBatchEntries(tool).length > 0) return undefined;

  let output = extractToolOutput(tool.output).text.trim();
  if (tool.status === "done") {
    const error = parseTaskToolOutput(tool.output)?.error;
    if (typeof error !== "string" || !error.trim()) return undefined;
    output = error;
  } else if (output.startsWith("{")) {
    output = extractErrorMessage(output) ?? output;
  }

  const candidates = [output, tool.error ?? ""]
    .map((text) => text.trim().replace(/^Error:\s*/, ""))
    .filter(Boolean);
  const readable = candidates.find((text) => !TECHNICAL_RE.test(text));
  if (readable) {
    const [first = "", ...rest] = readable.split(/\r?\n/);
    return {
      summary: first.trim(),
      detail: rest.join("\n").trim(),
      full: readable,
      technical: false,
    };
  }
  const raw = candidates[0] ?? "";
  return {
    summary: raw ? humanizeError(raw, t).title : "",
    detail: raw,
    full: raw,
    technical: true,
  };
}
