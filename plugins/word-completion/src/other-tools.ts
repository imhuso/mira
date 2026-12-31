import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/** Claude Code placeholders for pasted text and images: not words the user typed. */
const PLACEHOLDER = /\[(?:Pasted text|Image) #\d+[^\]]*\]/g;
/** Prompts that carry a credential are left out as a whole. */
const CREDENTIAL = /(?:api[_-]?key|secret|token|password|passwd)\s*[:=]\s*\S/i;

/** The prompt histories of Claude Code and Codex on this computer. */
export function otherToolHistoryFiles(): string[] {
  const { CLAUDE_CONFIG_DIR, CODEX_HOME } = process.env;
  return [
    path.join(CLAUDE_CONFIG_DIR?.trim() || path.join(os.homedir(), ".claude"), "history.jsonl"),
    path.join(CODEX_HOME?.trim() || path.join(os.homedir(), ".codex"), "history.jsonl"),
  ];
}

const DEFAULT_MAX_BYTES_PER_FILE = 4 * 1024 * 1024;
const DEFAULT_MAX_LINES_PER_FILE = 10_000;

export interface ReadOtherToolPromptsOptions {
  readonly maxBytesPerFile?: number;
  readonly maxLinesPerFile?: number;
}

function parsePromptsFromContent(
  content: string,
  maxLines: number,
  skipFirstPartialLine: boolean,
): string[] {
  const allLines = content.split("\n");
  const startIdx = skipFirstPartialLine ? 1 : 0;
  const effectiveStart = Math.max(startIdx, allLines.length - maxLines);
  const prompts: string[] = [];
  for (let i = effectiveStart; i < allLines.length; i++) {
    const text = promptOf(allLines[i]!);
    if (!text || text.startsWith("/") || CREDENTIAL.test(text)) continue;
    const prompt = text.replace(PLACEHOLDER, " ").trim();
    if (prompt) prompts.push(prompt);
  }
  return prompts;
}

/** Prompts in the order they were written. Files that do not exist or cannot be read are skipped. */
export function readOtherToolPrompts(
  files: readonly string[] = otherToolHistoryFiles(),
  options: ReadOtherToolPromptsOptions = {},
): string[] {
  const maxLines = options.maxLinesPerFile ?? DEFAULT_MAX_LINES_PER_FILE;
  const prompts: string[] = [];
  for (const file of files) {
    let content: string;
    try {
      content = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    prompts.push(...parsePromptsFromContent(content, maxLines, false));
  }
  return prompts;
}

/**
 * Reads external tool prompt histories asynchronously with per-file byte and line caps
 * (reading the most recent tail when a file exceeds `maxBytesPerFile`).
 */
export async function readOtherToolPromptsAsync(
  files: readonly string[] = otherToolHistoryFiles(),
  options: ReadOtherToolPromptsOptions = {},
): Promise<string[]> {
  const maxBytes = options.maxBytesPerFile ?? DEFAULT_MAX_BYTES_PER_FILE;
  const maxLines = options.maxLinesPerFile ?? DEFAULT_MAX_LINES_PER_FILE;
  const prompts: string[] = [];
  for (const file of files) {
    let handle: fs.promises.FileHandle | undefined;
    try {
      handle = await fs.promises.open(file, "r");
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size === 0) continue;
      const truncated = stat.size > maxBytes;
      const readSize = truncated ? maxBytes : stat.size;
      const offset = truncated ? stat.size - maxBytes : 0;
      const buf = Buffer.allocUnsafe(readSize);
      let totalRead = 0;
      while (totalRead < readSize) {
        const { bytesRead } = await handle.read(
          buf,
          totalRead,
          readSize - totalRead,
          offset + totalRead,
        );
        if (bytesRead <= 0) break;
        totalRead += bytesRead;
      }
      const content = buf.toString("utf8", 0, totalRead);
      prompts.push(...parsePromptsFromContent(content, maxLines, truncated));
    } catch {
      continue;
    } finally {
      await handle?.close().catch(() => {});
    }
  }
  return prompts;
}

/** Claude Code writes `display`, Codex writes `text`. The last line may be cut off mid-write. */
function promptOf(line: string): string | undefined {
  if (!line.trim()) return undefined;
  try {
    const record = JSON.parse(line) as { display?: unknown; text?: unknown } | null;
    const text = record?.display ?? record?.text;
    return typeof text === "string" ? text : undefined;
  } catch {
    return undefined;
  }
}
