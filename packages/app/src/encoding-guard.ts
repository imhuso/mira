/**
 * Garbled-text detection: rejects Chinese written as \uXXXX escapes,
 * UTF-8 re-encoded as Latin-1/CP1252, and the replacement character U+FFFD.
 *
 * Only checks new text supplied by the caller; existing files are not scanned. Two modes:
 * - `text`: natural language such as GitHub titles/bodies. Any CJK-range escape, or two or more \uXXXX escapes, is flagged.
 * - `code`: source code. Regex character-class ranges (\u4e00-\u9fff), emoji surrogate pairs, and single escapes are legitimate;
 *   only 2+ consecutive escapes inside the CJK range that are not range endpoints are flagged as garbled.
 * Both modes flag double-encoded fragments and U+FFFD. Lines containing `encoding-scan: allow` are skipped (test fixtures, etc.).
 */
import type {
  EncodingGuardService,
  EncodingIssue,
  EncodingIssueKind,
  EncodingScanMode,
  HookHandler,
  HookInvocation,
  HookVerdict,
} from "@mira/tool-api";

export const ALLOW_MARKER = "encoding-scan: allow";

// How UTF-8 multi-byte sequences look when rendered as CP1252 (or Latin-1 when the second byte lands in the C1 control range).
// Only combinations that never appear adjacent in normal text are included; legitimate Latin text such as café, på, Größe is excluded.
// Built from code points so the source itself contains no garbled samples.
const DOUBLE_ENCODED_FRAGMENTS: readonly string[] = [
  [0xc3, 0xa9], [0xc3, 0xa8], [0xc3, 0xa4], [0xc3, 0xb6], [0xc3, 0xbc], [0xc3, 0xa7],
  [0xef, 0xbc], [0xef, 0xbf],
  [0xe3, 0x20ac], [0xe3, 0x80], [0xe2, 0x20ac], [0xe2, 0x80],
  [0xe4, 0xb8], [0xe4, 0xba], [0xe6, 0x2dc], [0xe7, 0x161], [0xe8, 0xbf],
].map((cps) => String.fromCodePoint(...cps));

const DOUBLE_ENCODED_RE = new RegExp(
  DOUBLE_ENCODED_FRAGMENTS.map((f) => f.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"),
);
// CJK-related ranges: CJK Unified Ideographs and Extension A, kana and Chinese punctuation (3000–9FFF), fullwidth forms (FF00–FFEF)
const CJK_ESCAPE = String.raw`\\u(?:[3-9][0-9a-fA-F]{3}|[fF][fF][0-9a-eA-E][0-9a-fA-F])`;
const CJK_ESCAPE_RE = new RegExp(CJK_ESCAPE);
const CJK_ESCAPE_RUN_RE = new RegExp(`(?:${CJK_ESCAPE}){2,}`, "g");
const ANY_ESCAPE_RE = /\\u[0-9a-fA-F]{4}/g;
const REPLACEMENT_CHAR = "\uFFFD";

export function scanEncoding(text: string, mode: EncodingScanMode): readonly EncodingIssue[] {
  // Pure ASCII text without `\u` cannot match; skip line-by-line scanning
  if (!text.includes("\\u") && !/[^\x00-\x7f]/.test(text)) return [];
  const issues: EncodingIssue[] = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (line.includes(ALLOW_MARKER)) continue;
    const n = i + 1;
    if (line.includes(REPLACEMENT_CHAR)) {
      issues.push({ line: n, kind: "replacement-char", fragment: REPLACEMENT_CHAR });
    }
    const moji = DOUBLE_ENCODED_RE.exec(line);
    if (moji) issues.push({ line: n, kind: "double-encoded", fragment: moji[0] });
    if (!line.includes("\\u")) continue;
    if (mode === "text") {
      const cjk = CJK_ESCAPE_RE.exec(line);
      if (cjk) {
        issues.push({ line: n, kind: "cjk-escape", fragment: cjk[0] });
      } else {
        const all = line.match(ANY_ESCAPE_RE);
        if (all && all.length >= 2) issues.push({ line: n, kind: "escape-run", fragment: all[0] ?? "" });
      }
      continue;
    }
    for (const m of line.matchAll(CJK_ESCAPE_RUN_RE)) {
      const start = m.index ?? 0;
      const end = start + m[0].length;
      // Endpoints of regex character-class ranges: \u4e00-\u9fff
      if (line[start - 1] === "-" || line[end] === "-") continue;
      const run = m[0];
      issues.push({ line: n, kind: "cjk-escape", fragment: run.length > 40 ? `${run.slice(0, 40)}…` : run });
    }
  }
  return issues;
}

const KIND_LABEL: Record<EncodingIssueKind, { readonly zh: string; readonly en: string }> = {
  "replacement-char": { zh: "替换字符 U+FFFD（原字节已丢失）", en: "replacement character U+FFFD (original bytes lost)" },
  "double-encoded": {
    zh: "UTF-8 被按 Latin-1/CP1252 再编码（双重编码）",
    en: "UTF-8 re-encoded as Latin-1/CP1252 (double-encoded)",
  },
  "cjk-escape": { zh: "中文被写成了 \\uXXXX 转义", en: "Chinese text written as \\uXXXX escapes" },
  "escape-run": { zh: "出现多个字面 \\uXXXX 转义", en: "multiple literal \\uXXXX escapes" },
};

/** Human-readable rejection message shared by the tool hook and GitHub write paths. */
export function formatEncodingIssues(
  issues: readonly EncodingIssue[],
  opts: { readonly isEn: boolean; readonly subject: string },
): string {
  const lang = opts.isEn ? "en" : "zh";
  const head = opts.isEn
    ? `Encoding guard: ${opts.subject} contains garbled text and was rejected; nothing was written.`
    : `编码乱码守卫：${opts.subject}含乱码，已拒绝，未写入。`;
  const rows = issues
    .slice(0, 5)
    .map((it) => (opts.isEn ? `- line ${it.line}: ${KIND_LABEL[it.kind][lang]}: ${it.fragment}` : `- 第 ${it.line} 行 ${KIND_LABEL[it.kind][lang]}：${it.fragment}`));
  const fix = opts.isEn
    ? `Fix: write Chinese characters directly instead of \\uXXXX; replace double-encoded fragments with the original text. If a line must keep such content literally (e.g. a test fixture), add the comment \`${ALLOW_MARKER}\` on that line.`
    : `改法：中文直接写原字，不要写成 \\uXXXX；双重编码的片段换回原文。确实需要原样保留的行（例如测试夹具）在该行加注释 \`${ALLOW_MARKER}\`。`;
  return [head, ...rows, fix].join("\n");
}

/** New text carried by a write-type tool call; undefined for tools that write nothing. */
export function incomingWriteText(
  toolName: string,
  args: Readonly<Record<string, unknown>> | undefined,
): string | undefined {
  if (!args) return undefined;
  const parts: string[] = [];
  const push = (v: unknown): void => {
    if (typeof v === "string" && v) parts.push(v);
  };
  switch (toolName) {
    case "write":
      push(args.content);
      break;
    case "edit": {
      push(args.new_string);
      push(args.newText);
      if (Array.isArray(args.edits)) {
        for (const e of args.edits) {
          if (e && typeof e === "object") {
            const rec = e as Record<string, unknown>;
            push(rec.new_string);
            push(rec.newText);
          }
        }
      }
      // Hashline patches and unified diffs: only lines starting with `+` are newly written (excludes the `+++ ` diff header)
      for (const key of ["patch", "input", "diff"] as const) {
        const patch = args[key];
        if (typeof patch !== "string") continue;
        for (const l of patch.split("\n")) {
          if (l.startsWith("+") && !l.startsWith("+++ ")) parts.push(l.slice(1));
        }
      }
      break;
    }
    case "ast_edit":
      push(args.rewrite);
      break;
    default:
      return undefined;
  }
  return parts.length > 0 ? parts.join("\n") : undefined;
}

export function createEncodingGuardHook(deps: { readonly isEnglish: () => boolean }): HookHandler {
  return {
    id: "core.encoding-guard",
    label: "Encoding Guard",
    phase: "tool.before",
    failMode: "open",
    timeoutMs: 250,
    run(input: HookInvocation): HookVerdict {
      if (input.actor === "user" || !input.toolName) return { allow: true };
      const text = incomingWriteText(input.toolName.toLowerCase(), input.args);
      if (!text) return { allow: true };
      const issues = scanEncoding(text, "code");
      if (issues.length === 0) return { allow: true };
      const isEn = deps.isEnglish();
      return {
        allow: false,
        ruleId: "encoding-guard",
        reason: formatEncodingIssues(issues, { isEn, subject: isEn ? "the content to write" : "本次写入的内容" }),
      };
    },
  };
}

export function createEncodingGuardService(deps: { readonly isEnglish: () => boolean }): EncodingGuardService {
  return {
    scan: scanEncoding,
    format: (issues, subject) => formatEncodingIssues(issues, { isEn: deps.isEnglish(), subject }),
  };
}
