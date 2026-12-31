import type { ToolCallItem } from "../store/session-store.ts";

export type ToolKind =
  | "read"
  | "edit"
  | "write"
  | "delete"
  | "bash"
  | "search"
  | "glob"
  | "web"
  | "subagent"
  | "mcp"
  | "other";

export interface ClassifiedTool {
  readonly kind: ToolKind;
  readonly displayName: string;
  readonly serverName?: string;
}

const TOOL_KIND_MAP: Readonly<Record<string, ToolKind>> = {
  read: "read",
  read_file: "read",
  view_file: "read",
  edit: "edit",
  edit_file: "edit",
  multi_edit: "edit",
  replace: "edit",
  replace_file_content: "edit",
  multi_replace_file_content: "edit",
  patch: "edit",
  apply_patch: "edit",
  write: "write",
  write_file: "write",
  write_to_file: "write",
  create: "write",
  create_file: "write",
  delete: "delete",
  delete_file: "delete",
  remove_file: "delete",
  bash: "bash",
  sh: "bash",
  zsh: "bash",
  shell: "bash",
  run_command: "bash",
  exec: "bash",
  eval: "bash",
  execute: "bash",
  grep: "search",
  rg: "search",
  ripgrep: "search",
  search: "search",
  grep_search: "search",
  find: "glob",
  glob: "glob",
  ls: "glob",
  list_dir: "glob",
  find_by_name: "glob",
  list_files: "glob",
  web_search: "web",
  search_web: "web",
  fetch: "web",
  webfetch: "web",
  read_url_content: "web",
  http: "web",
  browser: "web",
  task: "subagent",
  subagent: "subagent",
  invoke_subagent: "subagent",
  agent: "subagent",
};

export function classifyTool(rawName: string): ClassifiedTool {
  const trimmed = rawName.trim();
  const lower = trimmed.toLowerCase();

  const known = TOOL_KIND_MAP[lower];
  if (known) {
    return { kind: known, displayName: trimmed };
  }

  // Standard MCP naming conventions: `mcp__server__tool` or `server:tool`
  if (trimmed.startsWith("mcp__")) {
    const rest = trimmed.slice(5);
    const sep = rest.indexOf("__");
    if (sep > 0) {
      const serverName = rest.slice(0, sep);
      const toolName = rest.slice(sep + 2) || rest;
      return { kind: "mcp", serverName, displayName: toolName };
    }
  }
  const colonIdx = trimmed.indexOf(":");
  if (colonIdx > 0 && colonIdx < trimmed.length - 1) {
    return {
      kind: "mcp",
      serverName: trimmed.slice(0, colonIdx),
      displayName: trimmed.slice(colonIdx + 1),
    };
  }

  return { kind: "other", displayName: trimmed || "tool" };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Canonical workspace-relative path without visual `…` middle truncation.
 * Strips `${cwd}/` when inside `cwd`, preserving the exact path otherwise so
 * lookup keys, `requestOpenDiff`, and `workspace.readFile` never lose segments.
 */
export function toWorkspaceRelativePath(rawPath: string, cwd?: string): string {
  const p = rawPath.trim();
  if (!p) return p;
  const normCwd = cwd?.trim().replace(/\/+$/, "");
  if (normCwd && normCwd !== "." && p.startsWith(`${normCwd}/`)) {
    return p.slice(normCwd.length + 1);
  }
  if (normCwd && normCwd !== "." && p === normCwd) {
    return ".";
  }
  return p;
}

export function shortenWorkspacePath(rawPath: string, cwd?: string): string {
  let p = rawPath.trim();
  if (!p) return p;

  const normCwd = cwd?.trim().replace(/\/+$/, "");
  if (normCwd && normCwd !== "." && p.startsWith(`${normCwd}/`)) {
    p = p.slice(normCwd.length + 1);
  } else if (normCwd && normCwd !== "." && p === normCwd) {
    return ".";
  } else {
    const homeMatch = /^\/(?:Users|home)\/[^/]+(\/.*)?$/.exec(p);
    if (homeMatch) {
      p = `~${homeMatch[1] ?? ""}`;
    }
  }

  if (p.length <= 68) {
    return p;
  }
  const parts = p.split("/").filter(Boolean);
  if (parts.length >= 3) {
    const head = parts[0]!;
    const tail = parts.slice(-2).join("/");
    const candidate = `${p.startsWith("/") ? "/" : ""}${head}/…/${tail}`;
    if (candidate.length <= 72) {
      return candidate;
    }
  }
  const base = parts[parts.length - 1] ?? p;
  return base.length > 68 ? `…${base.slice(-64)}` : `…/${base}`;
}

function extractPathField(obj: Record<string, unknown>): string | null {
  for (const key of [
    "path",
    "file_path",
    "filePath",
    "Path",
    "TargetFile",
    "dir",
    "directory",
    "SearchPath",
  ]) {
    const v = obj[key];
    if (typeof v === "string" && v.trim().length > 0) {
      return v.trim();
    }
  }
  return null;
}

export type ToolFileSemanticKind = "skill" | "command";

export interface ToolFileTarget {
  readonly kind: "read" | "edit" | "write" | "delete" | "search";
  readonly rawPath: string;
  readonly displayPath: string;
  readonly baseName: string;
  readonly dirName: string;
  readonly isDirectory?: boolean;
  readonly startLine?: number;
  readonly endLine?: number;
  readonly semanticKind?: ToolFileSemanticKind;
  readonly semanticLabel?: string;
  readonly semanticDescription?: string;
}

export interface DetectedSemanticFile {
  readonly semanticKind: ToolFileSemanticKind;
  readonly semanticLabel: string;
  readonly semanticDescription?: string;
}

const CUSTOM_COMMAND_MD_RE =
  /(?:^|\/)(?:\.mira|\.claude|\.agents|\.codex|\.cursor|\.omp)\/commands\/(.+)\.md$/i;

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function parseMarkdownFrontmatterMeta(output: unknown): {
  readonly name?: string;
  readonly description?: string;
} {
  if (output === undefined || output === null) return {};
  const text = extractToolOutput(output, "read").text;
  if (!text) return {};
  const rawLines = text.split(/\r?\n/, 40);
  const lines = rawLines.map((line) => line.replace(READ_LINE_PREFIX_RE, ""));
  let idx = 0;
  while (idx < lines.length && lines[idx]!.trim() === "") idx++;
  if (lines[idx]?.trim() !== "---") return {};
  idx++;
  let name: string | undefined;
  let description: string | undefined;
  for (; idx < lines.length; idx++) {
    const trimmed = lines[idx]!.trim();
    if (trimmed === "---" || trimmed === "...") break;
    const m = /^(name|description)\s*:\s*(.*)$/i.exec(trimmed);
    if (!m) continue;
    const key = m[1]!.toLowerCase();
    const val = unquoteYamlScalar(m[2] ?? "");
    if (!val || val === "|" || val === ">" || val === "|-" || val === ">-") {
      continue;
    }
    if (key === "name" && !name) {
      name = val;
    } else if (key === "description" && !description) {
      description = val.length > 140 ? `${val.slice(0, 137)}…` : val;
    }
  }
  return {
    ...(name ? { name } : {}),
    ...(description ? { description } : {}),
  };
}

/**
 * Recognizes skill packages (`.../SKILL.md`) and custom slash command files
 * (`.../.mira|claude|agents|.../commands/<name>.md`) so the stream UI can show
 * what the skill or command actually is instead of a generic `SKILL.md` / `.md` chip.
 */
export function detectSemanticFileTarget(
  cleanPath: string,
  output?: unknown,
): DetectedSemanticFile | null {
  const normalized = cleanPath.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  if (!normalized) return null;
  const segments = normalized.split("/").filter(Boolean);
  const fileName = segments[segments.length - 1];
  if (!fileName) return null;

  if (fileName.toLowerCase() === "skill.md") {
    const parent = segments.length >= 2 ? segments[segments.length - 2] : undefined;
    const fallbackName =
      parent && parent !== "." && parent !== ".." && parent.toLowerCase() !== "skills"
        ? parent
        : undefined;
    const meta = parseMarkdownFrontmatterMeta(output);
    const label = meta.name || fallbackName;
    if (!label) return null;
    return {
      semanticKind: "skill",
      semanticLabel: label,
      ...(meta.description ? { semanticDescription: meta.description } : {}),
    };
  }

  const cmdMatch = CUSTOM_COMMAND_MD_RE.exec(normalized);
  if (cmdMatch?.[1]) {
    const relStem = cmdMatch[1].replace(/\/+/g, ":").trim();
    const meta = parseMarkdownFrontmatterMeta(output);
    const rawName = (meta.name || relStem).replace(/^\/+/, "").trim();
    if (!rawName) return null;
    return {
      semanticKind: "command",
      semanticLabel: `/${rawName}`,
      ...(meta.description ? { semanticDescription: meta.description } : {}),
    };
  }

  return null;
}

const URI_SCHEME_RE = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/(.*)$/;

function safeDecodeUri(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export interface ToolSessionTarget {
  readonly sessionId: string;
  readonly turnIndex?: number;
  readonly canonicalUri: string;
}

export function extractToolSessionTarget(
  rawName: string,
  input: unknown,
): ToolSessionTarget | null {
  if (!isRecord(input) || classifyTool(rawName).kind !== "read") {
    return null;
  }
  const rawPath = extractPathField(input);
  if (!rawPath) return null;
  const trimmed = rawPath.trim();
  const lower = trimmed.toLowerCase();

  let rest = "";
  let isMiraScheme = false;
  if (
    lower.startsWith("mira://session/") ||
    lower.startsWith("mira:///session/")
  ) {
    isMiraScheme = true;
    rest = lower.startsWith("mira:///session/")
      ? trimmed.slice("mira:///session/".length)
      : trimmed.slice("mira://session/".length);
  } else if (lower.startsWith("session://")) {
    rest = trimmed.slice("session://".length).replace(/^\/+/, "");
    const head = (rest.split(/[/?]/)[0] ?? "").toLowerCase();
    if (!head || head === "list" || head === "search") {
      return null;
    }
  } else {
    return null;
  }

  const qIdx = rest.indexOf("?");
  const idSegment = (qIdx >= 0 ? rest.slice(0, qIdx) : rest)
    .replace(/\/+$/, "")
    .trim();
  if (!idSegment) return null;

  const sessionId = safeDecodeUri(idSegment);
  let turnIndex: number | undefined;
  const queryPart = qIdx >= 0 ? rest.slice(qIdx + 1) : "";
  if (queryPart) {
    const sp = new URLSearchParams(queryPart);
    const turnRaw = sp.get("turn");
    if (turnRaw !== null && /^\d+$/.test(turnRaw.trim())) {
      turnIndex = Number(turnRaw.trim());
    }
  }

  const canonicalUri = isMiraScheme
    ? trimmed
    : `mira://session/${encodeURIComponent(sessionId)}${
        turnIndex !== undefined ? `?turn=${turnIndex}` : ""
      }`;

  return {
    sessionId,
    ...(turnIndex !== undefined ? { turnIndex } : {}),
    canonicalUri,
  };
}

export function parseReadPathSelector(rawPath: string): {
  readonly cleanPath: string;
  readonly startLine?: number;
  readonly endLine?: number;
  readonly selectorLabel?: string;
} {
  const trimmed = rawPath.trim();
  const schemeMatch = URI_SCHEME_RE.exec(trimmed);
  if (schemeMatch) {
    const scheme = schemeMatch[1]!.toLowerCase();
    if (scheme !== "local" && scheme !== "file") {
      return { cleanPath: trimmed };
    }
  }
  let working = trimmed;
  // For `;`-separated batch read paths, extract the primary target for display
  if (working.includes(";")) {
    working = working.split(";")[0]?.trim() ?? working;
  }
  let isRaw = false;
  let isOutline = false;
  if (/:raw$/i.test(working)) {
    isRaw = true;
    working = working.slice(0, -4);
  } else if (/:(?:outline|symbols)$/i.test(working)) {
    isOutline = true;
    working = working.replace(/:(?:outline|symbols)$/i, "");
  }
  const m = /:([0-9,\-]+)$/.exec(working);
  if (!m || m.index <= 1) {
    return {
      cleanPath: working,
      ...(isRaw
        ? { selectorLabel: "raw" }
        : isOutline
          ? { selectorLabel: "outline" }
          : {}),
    };
  }
  const cleanPath = working.slice(0, m.index);
  const sel = m[1]!;
  const firstSeg = sel.split(",")[0] ?? "";
  let startLine: number | undefined;
  let endLine: number | undefined;
  const rangeM = /^(\d*)-(\d*)$/.exec(firstSeg);
  if (rangeM) {
    startLine = rangeM[1] ? Math.max(1, Number.parseInt(rangeM[1], 10)) : 1;
    endLine = rangeM[2] ? Math.max(startLine, Number.parseInt(rangeM[2], 10)) : undefined;
  } else if (/^\d+$/.test(firstSeg)) {
    startLine = Math.max(1, Number.parseInt(firstSeg, 10));
    endLine = startLine;
  }
  return {
    cleanPath,
    ...(startLine !== undefined ? { startLine } : {}),
    ...(endLine !== undefined ? { endLine } : {}),
    selectorLabel: isRaw ? `${sel}:raw` : sel,
  };
}

const DIR_TREE_ENTRY_RE = /^ {2,}- /;
const READ_LINE_PREFIX_RE = /^\s*\d+(?:\t|\||:\s?|[#a-fA-F0-9]*\|)/;

/**
 * Detects whether a `read` tool call targeted a directory rather than a regular file.
 * Checks explicit `output.details.isDirectory` / `output.isDirectory`, trailing `/` or `.`
 * in the path, and fallback directory-tree text output (`(empty directory)` or indented
 * `- entry` tree lines when history was persisted without structured `details`).
 */
export function isDirectoryReadResult(
  rawPath: string,
  output?: unknown,
): boolean {
  const cleanPath = parseReadPathSelector(rawPath).cleanPath.trim();
  if (
    cleanPath === "." ||
    cleanPath === ".." ||
    /\/+$/.test(cleanPath)
  ) {
    return true;
  }
  if (isRecord(output)) {
    if (output.isDirectory === true) {
      return true;
    }
    if (isRecord(output.details) && output.details.isDirectory === true) {
      return true;
    }
  }
  if (output !== undefined && output !== null) {
    const outText = extractToolOutput(output, "read").text.trim();
    if (!outText) return false;
    if (outText === "(empty directory)") {
      return true;
    }
    const lines = outText.split("\n").filter((l) => l.trim().length > 0);
    if (lines.length >= 2 && !READ_LINE_PREFIX_RE.test(lines[0]!)) {
      const sample = lines.slice(1, 7);
      if (sample.length > 0 && sample.every((l) => DIR_TREE_ENTRY_RE.test(l))) {
        return true;
      }
    }
  }
  return false;
}

export function extractToolFileTarget(
  rawName: string,
  input: unknown,
  cwd?: string,
  output?: unknown,
): ToolFileTarget | null {
  if (!isRecord(input)) {
    return null;
  }
  const { kind } = classifyTool(rawName);
  if (
    kind !== "read" &&
    kind !== "edit" &&
    kind !== "write" &&
    kind !== "delete" &&
    kind !== "search"
  ) {
    return null;
  }

  let rawPath = extractPathField(input);
  if (!rawPath && kind === "edit") {
    const patchSource =
      typeof input.patch === "string"
        ? input.patch
        : typeof input.input === "string"
          ? input.input
          : undefined;
    if (patchSource) {
      const headerM = /^\s*\[([^\]#\r\n]+?)(?:#[a-fA-F0-9]{4})?\]/m.exec(
        patchSource,
      );
      if (headerM?.[1]) {
        rawPath = headerM[1].trim();
      }
    }
  }
  if (!rawPath && Array.isArray(input.edits) && input.edits.length > 0) {
    const first = input.edits[0];
    if (isRecord(first)) {
      rawPath = extractPathField(first);
    }
  }
  if (!rawPath) {
    return null;
  }

  const parsedSel = kind === "read" ? parseReadPathSelector(rawPath) : { cleanPath: rawPath };
  let trimmed = parsedSel.cleanPath.trim();
  const schemeMatch = URI_SCHEME_RE.exec(trimmed);
  if (schemeMatch) {
    const scheme = schemeMatch[1]!.toLowerCase();
    const rest = schemeMatch[2] ?? "";
    if (scheme === "local") {
      trimmed = rest.replace(/^\/+/, "");
    } else if (scheme === "file") {
      const hashIdx = rest.indexOf("#");
      trimmed = safeDecodeUri(hashIdx >= 0 ? rest.slice(0, hashIdx) : rest);
    } else {
      // Virtual / network URLs (`session://`, `mira://`, `git://`, `agent://`, `proc://`, `http(s)://`, etc.) are not workspace files.
      return null;
    }
  }
  const isDirectory =
    kind === "read" && isDirectoryReadResult(rawPath, output);
  trimmed = trimmed.replace(/\/+$/, "");
  if (!trimmed || trimmed === ".") {
    return null;
  }

  const base = trimmed.split("/").pop() ?? trimmed;
  // For `search`, only treat `path` as a clickable file if it clearly has a file extension.
  if (kind === "search" && !/\.[a-zA-Z0-9]{1,8}$/.test(base)) {
    return null;
  }

  const displayPath = shortenWorkspacePath(trimmed, cwd);
  const parts = displayPath.split("/").filter(Boolean);
  const baseName = parts[parts.length - 1] ?? base;
  const dirName = parts.slice(0, -1).join("/");

  const startLine =
    parsedSel.startLine ??
    (typeof input.offset === "number" && input.offset > 0
      ? Math.floor(input.offset)
      : typeof input.StartLine === "number" && input.StartLine > 0
        ? Math.floor(input.StartLine)
        : undefined);
  const limit =
    typeof input.limit === "number" && input.limit > 0
      ? Math.floor(input.limit)
      : undefined;
  const endLine =
    parsedSel.endLine ??
    (typeof input.EndLine === "number" && input.EndLine > 0
      ? Math.floor(input.EndLine)
      : startLine !== undefined && limit !== undefined
        ? startLine + Math.max(0, limit - 1)
        : undefined);

  const semantic =
    !isDirectory && (kind === "read" || kind === "edit" || kind === "write" || kind === "delete")
      ? detectSemanticFileTarget(trimmed, kind === "read" ? output : undefined)
      : null;

  return {
    kind,
    rawPath: trimmed,
    displayPath,
    baseName,
    dirName,
    ...(isDirectory ? { isDirectory: true } : {}),
    ...(startLine !== undefined ? { startLine } : {}),
    ...(endLine !== undefined && endLine >= (startLine ?? 1)
      ? { endLine }
      : {}),
    ...(semantic
      ? {
          semanticKind: semantic.semanticKind,
          semanticLabel: semantic.semanticLabel,
          ...(semantic.semanticDescription
            ? { semanticDescription: semantic.semanticDescription }
            : {}),
        }
      : {}),
  };
}

function stripLeadingCwdPrefix(rawCmd: string, cwd?: string): string {
  let cmd = rawCmd.trim().replace(/\s*\n\s*/g, "; ");
  const normCwd = cwd?.trim().replace(/\/+$/, "");
  if (normCwd && normCwd !== ".") {
    const prefixQuotes = [
      `cd "${normCwd}" && `,
      `cd '${normCwd}' && `,
      `cd ${normCwd} && `,
    ];
    for (const pref of prefixQuotes) {
      if (cmd.startsWith(pref)) {
        cmd = cmd.slice(pref.length).trim();
        break;
      }
    }
  }
  return cmd;
}

/**
 * Extracts a concise single-line summary from an `eval` code cell when no explicit
 * `title` was supplied (unwrapping `sh(...)` shell calls or taking the first statement).
 */
export function summarizeEvalCode(code: string, cwd?: string): string | null {
  const trimmed = code.trim();
  if (!trimmed) return null;

  // Unwrap common `sh('...')`, `sh("...")`, or `sh(\`...\`)` invocations
  const shMatch = /\bsh\(\s*(['"`])([\s\S]*?)\1/.exec(trimmed);
  if (shMatch?.[2]?.trim()) {
    const cmd = stripLeadingCwdPrefix(shMatch[2], cwd).replace(/\s+/g, " ");
    if (cmd) {
      return cmd.length > 76 ? `${cmd.slice(0, 76)}…` : cmd;
    }
  }

  for (const rawLine of trimmed.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith("//")) continue;
    const compact = line.replace(/\s+/g, " ");
    return compact.length > 76 ? `${compact.slice(0, 76)}…` : compact;
  }
  return null;
}

export function summarizeToolTarget(
  rawName: string,
  input: unknown,
  cwd?: string,
  output?: unknown,
): string | null {
  if (typeof input === "string" && input.trim().length > 0) {
    const line = input.trim().replace(/\s+/g, " ");
    return line.length > 76 ? `${line.slice(0, 76)}…` : line;
  }

  const lowerName = rawName.trim().toLowerCase();

  if (lowerName === "wait") {
    if (isRecord(input) && Array.isArray(input.agentIds) && input.agentIds.length > 0) {
      const ids = input.agentIds
        .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
        .map((x) => x.trim());
      if (ids.length > 0) {
        const joined = ids.join(", ");
        return joined.length > 72 ? `${joined.slice(0, 72)}…` : joined;
      }
    }
    if (output !== undefined && output !== null) {
      const outText = extractToolOutput(output).text.trim();
      if (outText.startsWith("{")) {
        try {
          const parsed = JSON.parse(outText) as Record<string, unknown>;
          const name =
            typeof parsed.name === "string" && parsed.name.trim()
              ? parsed.name.trim()
              : typeof parsed.agentId === "string"
                ? parsed.agentId
                : typeof parsed.id === "string"
                  ? parsed.id
                  : null;
          if (name) {
            const st =
              typeof parsed.status === "string" &&
              parsed.status !== "idle" &&
              parsed.status !== "done"
                ? ` (${parsed.status})`
                : "";
            return `${name}${st}`;
          }
        } catch {
          // ignore non-JSON output
        }
      } else if (outText.length > 0) {
        const oneLine = outText.replace(/\s+/g, " ");
        return oneLine.length > 72 ? `${oneLine.slice(0, 72)}…` : oneLine;
      }
    }
    return null;
  }

  if (!isRecord(input)) {
    return null;
  }

  if (lowerName === "eval") {
    if (typeof input.title === "string" && input.title.trim().length > 0) {
      const t = input.title.trim().replace(/\s+/g, " ");
      return t.length > 76 ? `${t.slice(0, 76)}…` : t;
    }
    if (typeof input.code === "string") {
      return summarizeEvalCode(input.code, cwd);
    }
  }

  const { kind } = classifyTool(rawName);

  if (kind === "subagent" && Array.isArray(input.tasks) && input.tasks.length > 0) {
    const labels: string[] = [];
    for (const item of input.tasks) {
      if (!isRecord(item)) continue;
      const label =
        typeof item.name === "string" && item.name.trim()
          ? item.name.trim()
          : typeof item.agent === "string" && item.agent.trim()
            ? item.agent.trim()
            : null;
      if (label) labels.push(label);
    }
    if (labels.length > 0) {
      const head = labels.slice(0, 3).join(", ");
      const rest = labels.length > 3 ? ` +${labels.length - 3}` : "";
      const combined = `${head}${rest}`;
      return combined.length > 76 ? `${combined.slice(0, 76)}…` : combined;
    }
  }

  if (kind === "bash") {
    const cmdRaw =
      typeof input.command === "string"
        ? input.command
        : typeof input.CommandLine === "string"
          ? input.CommandLine
          : typeof input.cmd === "string"
            ? input.cmd
            : null;
    if (cmdRaw) {
      const cmd = stripLeadingCwdPrefix(cmdRaw, cwd);
      return cmd.length > 76 ? `${cmd.slice(0, 76)}…` : cmd;
    }
  }

  if (kind === "read") {
    const rawPath = extractPathField(input);
    if (rawPath) {
      const schemeMatch = URI_SCHEME_RE.exec(rawPath.trim());
      if (schemeMatch) {
        const scheme = schemeMatch[1]!.toLowerCase();
        const rest = schemeMatch[2] ?? "";
        if (scheme === "session") {
          const qIdx = rest.indexOf("?");
          const route = (qIdx >= 0 ? rest.slice(0, qIdx) : rest)
            .replace(/^\/+/, "")
            .replace(/\/+$/, "")
            .trim();
          const sp = new URLSearchParams(qIdx >= 0 ? rest.slice(qIdx + 1) : "");
          const qParam = (
            sp.get("q") ??
            sp.get("query") ??
            sp.get("search") ??
            ""
          ).trim();
          if (route.toLowerCase().startsWith("search/")) {
            return safeDecodeUri(route.slice("search/".length)).trim() || null;
          }
          if (route.toLowerCase() === "search" || qParam) {
            return qParam || null;
          }
          if (!route || route.toLowerCase() === "list") {
            return null;
          }
          const sessionId = safeDecodeUri(route);
          const turnRaw = sp.get("turn");
          return turnRaw !== null && /^\d+$/.test(turnRaw.trim())
            ? `${sessionId}#${Number(turnRaw.trim()) + 1}`
            : sessionId;
        }
        if (scheme !== "local" && scheme !== "file") {
          const decoded = safeDecodeUri(rawPath.trim());
          return decoded.length > 72 ? `${decoded.slice(0, 72)}…` : decoded;
        }
      }

      const sel = parseReadPathSelector(rawPath);
      const short = shortenWorkspacePath(sel.cleanPath, cwd);
      if (sel.selectorLabel) {
        return `${short}:${sel.selectorLabel}`;
      }
      const start =
        typeof input.offset === "number"
          ? input.offset
          : typeof input.StartLine === "number"
            ? input.StartLine
            : undefined;
      const limit = typeof input.limit === "number" ? input.limit : undefined;
      const end =
        typeof input.EndLine === "number"
          ? input.EndLine
          : start !== undefined && limit !== undefined
            ? start + Math.max(0, limit - 1)
            : undefined;
      if (start !== undefined && end !== undefined) {
        return `${short}:${start}–${end}`;
      }
      if (start !== undefined) {
        return `${short}:${start}`;
      }
      return short;
    }
  }

  if (kind === "search") {
    const pattern =
      typeof input.pattern === "string"
        ? input.pattern
        : typeof input.query === "string"
          ? input.query
          : typeof input.Query === "string"
            ? input.Query
            : null;
    const scopePath = extractPathField(input);
    if (pattern) {
      const shortPattern =
        pattern.length > 44 ? `${pattern.slice(0, 44)}…` : pattern;
      if (scopePath) {
        return `${shortPattern} · ${shortenWorkspacePath(scopePath, cwd)}`;
      }
      return shortPattern;
    }
  }

  const rawPath = extractPathField(input);
  if (rawPath) {
    return shortenWorkspacePath(rawPath, cwd);
  }

  for (const key of [
    "title",
    "summary",
    "command",
    "CommandLine",
    "query",
    "pattern",
    "url",
    "uri",
    "name",
    "role",
    "Role",
    "skill",
    "description",
    "prompt",
    "Prompt",
  ]) {
    const val = input[key];
    if (typeof val === "string" && val.trim().length > 0) {
      const oneLine = val.trim().replace(/\s+/g, " ");
      return oneLine.length > 72 ? `${oneLine.slice(0, 72)}…` : oneLine;
    }
  }

  return null;
}

// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /\x1b(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE_RE, "").replace(/\r\n/g, "\n");
}

export interface ExtractedToolOutput {
  readonly kind: "empty" | "text" | "json";
  readonly text: string;
  readonly lineCount: number;
  readonly exitCode?: number;
}

/** `details.rtk` on bash results: command ran through rtk; savings when rtk's ledger recorded it. */
export interface BashRtkInfo {
  readonly savedTokens?: number;
  readonly savingsPct?: number;
}

export function extractBashRtkInfo(output: unknown): BashRtkInfo | null {
  if (!isRecord(output) || !isRecord(output.details)) return null;
  const rtk = output.details.rtk;
  if (!isRecord(rtk) || rtk.rewritten !== true) return null;
  return {
    ...(typeof rtk.savedTokens === "number" ? { savedTokens: rtk.savedTokens } : {}),
    ...(typeof rtk.savingsPct === "number" ? { savingsPct: rtk.savingsPct } : {}),
  };
}

export function extractToolOutput(
  output: unknown,
  toolKind?: ToolKind,
): ExtractedToolOutput {
  if (output === undefined || output === null) {
    return { kind: "empty", text: "", lineCount: 0 };
  }

  if (typeof output === "string") {
    const cleaned = stripAnsi(output).trimEnd();
    if (!cleaned) return { kind: "empty", text: "", lineCount: 0 };
    return {
      kind: "text",
      text: cleaned,
      lineCount: cleaned.split("\n").length,
    };
  }

  if (isRecord(output)) {
    // Suppress trivial `{ ok: true }` acknowledgement on edit/write tools
    if (
      (toolKind === "edit" || toolKind === "write") &&
      Object.keys(output).length === 1 &&
      output.ok === true
    ) {
      return { kind: "empty", text: "", lineCount: 0 };
    }

    // Standard MCP / RuntimeSessionToolResult / PI AgentToolResult `{ content: [...] }`
    if (Array.isArray(output.content)) {
      const parts: string[] = [];
      for (const item of output.content) {
        if (!isRecord(item)) continue;
        if (item.type === "text" && typeof item.text === "string") {
          parts.push(stripAnsi(item.text));
        } else if (item.type === "resource") {
          if (typeof item.text === "string") {
            parts.push(stripAnsi(item.text));
          } else if (typeof item.uri === "string") {
            parts.push(item.uri);
          }
        } else if (item.type === "json" && item.data !== undefined) {
          parts.push(safeJson(item.data));
        }
      }
      if (parts.length > 0) {
        const details = isRecord(output.details) ? output.details : undefined;
        const fullEditOutput =
          toolKind === "edit" &&
          typeof details?.fullOutput === "string" &&
          details.fullOutput.trim().length > 0
            ? stripAnsi(details.fullOutput).trimEnd()
            : undefined;
        const joined = fullEditOutput ?? parts.join("\n").trimEnd();
        if (!joined) return { kind: "empty", text: "", lineCount: 0 };
        const exitCode =
          typeof output.exitCode === "number"
            ? output.exitCode
            : typeof details?.exitCode === "number"
              ? details.exitCode
              : undefined;
        return {
          kind: "text",
          text: joined,
          lineCount: joined.split("\n").length,
          ...(exitCode !== undefined ? { exitCode } : {}),
        };
      }
    }

    // Shell style `{ stdout, stderr, exitCode }`
    if (typeof output.stdout === "string" || typeof output.stderr === "string") {
      const outStr = typeof output.stdout === "string" ? stripAnsi(output.stdout).trimEnd() : "";
      const errStr = typeof output.stderr === "string" ? stripAnsi(output.stderr).trimEnd() : "";
      const combined = [outStr, errStr].filter(Boolean).join("\n");
      const exitCode =
        typeof output.exitCode === "number" ? output.exitCode : undefined;
      if (!combined && exitCode === undefined) {
        return { kind: "empty", text: "", lineCount: 0 };
      }
      return {
        kind: "text",
        text: combined,
        lineCount: combined ? combined.split("\n").length : 0,
        ...(exitCode !== undefined ? { exitCode } : {}),
      };
    }

    if (typeof output.output === "string" && Object.keys(output).length <= 2) {
      const cleaned = stripAnsi(output.output).trimEnd();
      if (!cleaned) return { kind: "empty", text: "", lineCount: 0 };
      return {
        kind: "text",
        text: cleaned,
        lineCount: cleaned.split("\n").length,
      };
    }
  }

  const json = safeJson(output);
  return {
    kind: "json",
    text: json,
    lineCount: json.split("\n").length,
  };
}

export function safeJson(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

export interface ReadImageInfo {
  readonly path: string;
  readonly mimeType: string;
  readonly size: number;
}

// The whole output of an image read. Text reads always carry a `[path#TAG]` header, and
// batched reads join several results, so neither can match.
const READ_IMAGE_RE = /^\[(.+)\] Image file \((image\/(?:png|jpeg|gif|webp|bmp|avif|x-icon|tiff)), (\d+) bytes\)\.$/;
const RASTER_PATH_RE = /\.(?:png|jpe?g|gif|webp|bmp|avif|ico|tiff?)$/i;

// Core stores large outputs as JSON cut in the middle of the image data, so it cannot be parsed whole.
const STORED_IMAGE_OUTPUT_RE =
  /^\{"content":\[\{"type":"text","text":("(?:[^"\\]|\\.)*")\},\{"type":"image",/;

/** Detects a successful raster image `read` from its live or stored output. */
export function extractReadImage(output: unknown): ReadImageInfo | null {
  const storedText =
    typeof output === "string" ? STORED_IMAGE_OUTPUT_RE.exec(output)?.[1] : undefined;
  const text = storedText
    ? (JSON.parse(storedText) as string)
    : extractToolOutput(output, "read").text;
  const match = READ_IMAGE_RE.exec(text);
  if (!match) return null;
  const [, path, mimeType, size] = match;
  const hasImageBlock =
    storedText !== undefined ||
    (isRecord(output) &&
      Array.isArray(output.content) &&
      output.content.some((block) => isRecord(block) && block.type === "image"));
  if (!hasImageBlock && !RASTER_PATH_RE.test(path!)) return null;
  return { path: path!, mimeType: mimeType!, size: Number(size) };
}

export interface InlinePatchLine {
  readonly kind: "ctx" | "add" | "del" | "skip";
  readonly content: string;
}

export interface ExtractedEditInfo {
  readonly filePath?: string;
  readonly additions: number;
  readonly deletions: number;
  readonly lines: readonly InlinePatchLine[];
  readonly isFullWrite?: boolean;
  readonly diagnosticErrors?: number;
}

function splitLinesPreserve(text: string): string[] {
  if (!text) return [];
  const normalized = text.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  if (lines.length > 1 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

export function buildCompactPatch(
  oldText: string,
  newText: string,
  contextLines = 2,
): { additions: number; deletions: number; lines: InlinePatchLine[] } {
  const a = splitLinesPreserve(oldText);
  const b = splitLinesPreserve(newText);

  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) {
    prefix++;
  }

  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix++;
  }

  const midA = a.slice(prefix, a.length - suffix);
  const midB = b.slice(prefix, b.length - suffix);

  const out: InlinePatchLine[] = [];
  const ctxStart = Math.max(0, prefix - contextLines);
  if (ctxStart > 0) {
    out.push({ kind: "skip", content: `… ${ctxStart} unchanged lines` });
  }
  for (let i = ctxStart; i < prefix; i++) {
    out.push({ kind: "ctx", content: a[i]! });
  }

  // Use simple LCS when middle hunk is reasonably sized so unchanged lines inside the edit stay contextual
  if (midA.length > 0 && midB.length > 0 && midA.length * midB.length <= 2500) {
    const m = midA.length;
    const n = midB.length;
    const dp = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        dp[i]![j] =
          midA[i] === midB[j]
            ? (dp[i + 1]![j + 1]! + 1)
            : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
      }
    }
    let i = 0;
    let j = 0;
    let additions = 0;
    let deletions = 0;
    while (i < m && j < n) {
      if (midA[i] === midB[j]) {
        out.push({ kind: "ctx", content: midA[i]! });
        i++;
        j++;
      } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
        out.push({ kind: "del", content: midA[i]! });
        deletions++;
        i++;
      } else {
        out.push({ kind: "add", content: midB[j]! });
        additions++;
        j++;
      }
    }
    while (i < m) {
      out.push({ kind: "del", content: midA[i++]! });
      deletions++;
    }
    while (j < n) {
      out.push({ kind: "add", content: midB[j++]! });
      additions++;
    }

    const suffixEnd = Math.min(suffix, contextLines);
    for (let k = 0; k < suffixEnd; k++) {
      out.push({ kind: "ctx", content: a[a.length - suffix + k]! });
    }
    if (suffix > suffixEnd) {
      out.push({
        kind: "skip",
        content: `… ${suffix - suffixEnd} unchanged lines`,
      });
    }
    return { additions, deletions, lines: out };
  }

  for (const line of midA) {
    out.push({ kind: "del", content: line });
  }
  for (const line of midB) {
    out.push({ kind: "add", content: line });
  }
  const suffixEnd = Math.min(suffix, contextLines);
  for (let k = 0; k < suffixEnd; k++) {
    out.push({ kind: "ctx", content: a[a.length - suffix + k]! });
  }
  if (suffix > suffixEnd) {
    out.push({
      kind: "skip",
      content: `… ${suffix - suffixEnd} unchanged lines`,
    });
  }

  return {
    additions: midB.length,
    deletions: midA.length,
    lines: out,
  };
}

function parseOutputUnifiedDiff(
  output: unknown,
  fallbackPath?: string,
): ExtractedEditInfo | null {
  const outText = extractToolOutput(output, "edit").text;
  if (!outText) return null;

  const diagMatch = /Diagnostics\s*\((\d+)\s+errors?/i.exec(outText);
  const diagnosticErrors = diagMatch
    ? Number.parseInt(diagMatch[1]!, 10)
    : undefined;

  if (!outText.includes("@@ ")) {
    return null;
  }

  const rawLines = outText.replace(/\r\n/g, "\n").split("\n");
  let detectedPath = fallbackPath;
  const patchLines: InlinePatchLine[] = [];
  let additions = 0;
  let deletions = 0;
  let inDiff = false;

  for (const line of rawLines) {
    if (line.startsWith("Diagnostics (")) break;
    if (line.startsWith("+++ b/")) {
      const p = line.slice(6).trim();
      if (p && !detectedPath) detectedPath = p;
      continue;
    }
    if (line.startsWith("--- a/")) {
      continue;
    }
    if (line.startsWith("@@ ")) {
      if (inDiff && patchLines.length > 0) {
        patchLines.push({ kind: "skip", content: "···" });
      }
      inDiff = true;
      continue;
    }
    if (!inDiff) continue;
    if (line.startsWith("+")) {
      patchLines.push({ kind: "add", content: line.slice(1) });
      additions++;
    } else if (line.startsWith("-")) {
      patchLines.push({ kind: "del", content: line.slice(1) });
      deletions++;
    } else if (line.startsWith(" ")) {
      patchLines.push({ kind: "ctx", content: line.slice(1) });
    } else if (line.startsWith("[") && line.includes("#")) {
      // Next multi-file header
      inDiff = false;
    }
  }

  if (patchLines.length === 0 && additions === 0 && deletions === 0) {
    return null;
  }

  return {
    ...(detectedPath ? { filePath: detectedPath } : {}),
    additions,
    deletions,
    lines: patchLines,
    ...(diagnosticErrors && diagnosticErrors > 0
      ? { diagnosticErrors }
      : {}),
  };
}

export function extractToolEditInfo(
  rawName: string,
  input: unknown,
  output?: unknown,
): ExtractedEditInfo | null {
  if (!isRecord(input)) return null;
  const { kind } = classifyTool(rawName);
  const filePath = extractPathField(input) ?? undefined;

  if (kind === "edit") {
    // When completed output contains the exact unified diff + diagnostics, prefer it for accurate +/- display
    if (output !== undefined) {
      const fromOutput = parseOutputUnifiedDiff(output, filePath);
      if (fromOutput) return fromOutput;
    }

    // Hashline `[path#TAG]` patch string (supports both Compact v2 `PUT N.=M:` + `+` body and Legacy v1 `PUT N-M ... END`)
    const patchSource =
      typeof input.patch === "string" && input.patch.trim().length > 0
        ? input.patch
        : typeof input.input === "string" && input.input.trim().length > 0
          ? input.input
          : undefined;

    if (patchSource) {
      const patchLines = patchSource.replace(/\r\n/g, "\n").split("\n");
      const headerMatch = /^\s*\[([^\]#\r\n]+?)(?:#[a-fA-F0-9]{4})?\]\s*$/m.exec(
        patchSource,
      );
      const patchPath = filePath ?? headerMatch?.[1]?.trim();
      let totalAdd = 0;
      let totalDel = 0;
      const allLines: InlinePatchLine[] = [];
      let i = 0;
      while (i < patchLines.length) {
        const trimmed = patchLines[i]!.trim();
        const cutM =
          /^CUT\s+(\d+)(?::[a-f0-9]+)?\s*(?:(?:\.=|\.\.|-)(\d+)(?::[a-f0-9]+)?)?(?:\s+@[a-zA-Z0-9_-]+)?$/i.exec(
            trimmed,
          );
        if (cutM) {
          const s = Number.parseInt(cutM[1]!, 10);
          const e = cutM[2] ? Number.parseInt(cutM[2], 10) : s;
          totalDel += Math.max(1, e - s + 1);
          i++;
          continue;
        }
        // Compact v2 `PUT 10.=12:`, `PUT <10:`, `PUT >10:`, `PUT >$:` with `+`-prefixed lines
        const compactM =
          /^PUT\s+(?:([<>])([^\s:]+)|(\d+)(?::[a-f0-9]+)?(?:(?:\.=|\.\.|-)(\d+)(?::[a-f0-9]+)?)?)\s*(:)?$/i.exec(
            trimmed,
          );
        if (
          compactM &&
          (compactM[5] === ":" ||
            Boolean(compactM[1]) ||
            (patchLines[i + 1] ?? "").startsWith("+"))
        ) {
          if (compactM[3]) {
            const s = Number.parseInt(compactM[3], 10);
            const e = compactM[4] ? Number.parseInt(compactM[4], 10) : s;
            totalDel += Math.max(1, e - s + 1);
          }
          i++;
          while (i < patchLines.length && patchLines[i]!.startsWith("+")) {
            const rawPlus = patchLines[i]!;
            allLines.push({
              kind: "add",
              content: rawPlus === "+" ? "" : rawPlus.slice(1),
            });
            totalAdd++;
            i++;
          }
          continue;
        }
        // Legacy v1 `PUT N-M ... END` / `INSERT N ... END`
        const bodyM =
          /^(PUT|INSERT)\s+(\d+)(?::[a-f0-9]+)?(?:-(\d+)(?::[a-f0-9]+)?)?$/i.exec(
            trimmed,
          );
        if (bodyM) {
          const verb = bodyM[1]!.toLowerCase();
          if (verb === "put") {
            const s = Number.parseInt(bodyM[2]!, 10);
            const e = bodyM[3] ? Number.parseInt(bodyM[3], 10) : s;
            totalDel += Math.max(1, e - s + 1);
          }
          i++;
          while (i < patchLines.length && patchLines[i]!.trim() !== "END") {
            allLines.push({ kind: "add", content: patchLines[i]! });
            totalAdd++;
            i++;
          }
          if (i < patchLines.length) i++;
          continue;
        }
        i++;
      }
      if (totalAdd > 0 || totalDel > 0) {
        return {
          ...(patchPath ? { filePath: patchPath } : {}),
          additions: totalAdd,
          deletions: totalDel,
          lines: allLines,
        };
      }
    }

    // Multi-edit or structured hashline `edits` array
    if (Array.isArray(input.edits)) {
      let totalAdd = 0;
      let totalDel = 0;
      const allLines: InlinePatchLine[] = [];
      for (const ed of input.edits) {
        if (!isRecord(ed)) continue;
        const o =
          typeof ed.oldText === "string"
            ? ed.oldText
            : typeof ed.old_string === "string"
              ? ed.old_string
              : null;
        const n =
          typeof ed.newText === "string"
            ? ed.newText
            : typeof ed.new_string === "string"
              ? ed.new_string
              : null;
        if (o !== null && n !== null) {
          const patch = buildCompactPatch(o, n, 1);
          totalAdd += patch.additions;
          totalDel += patch.deletions;
          if (allLines.length > 0) {
            allLines.push({ kind: "skip", content: "···" });
          }
          allLines.push(...patch.lines);
          continue;
        }
        // Structured hashline op (`{ op: "put" | "insert" | "cut", line/start/end, content }`)
        const rawOp = typeof ed.op === "string" ? ed.op.toLowerCase() : "put";
        const sLine =
          typeof ed.start === "number"
            ? Math.floor(ed.start)
            : typeof ed.line === "number"
              ? Math.floor(ed.line)
              : -1;
        const eLine = typeof ed.end === "number" ? Math.floor(ed.end) : sLine;
        if (sLine >= 0) {
          if (rawOp === "cut" || rawOp === "put") {
            totalDel += Math.max(1, eLine - sLine + 1);
          }
          if (rawOp !== "cut" && typeof ed.content === "string") {
            const added = splitLinesPreserve(ed.content);
            totalAdd += added.length;
            if (allLines.length > 0 && added.length > 0) {
              allLines.push({ kind: "skip", content: "···" });
            }
            for (const l of added) {
              allLines.push({ kind: "add", content: l });
            }
          }
        }
      }
      if (allLines.length > 0 || totalDel > 0) {
        return {
          ...(filePath ? { filePath } : {}),
          additions: totalAdd,
          deletions: totalDel,
          lines: allLines,
        };
      }
    }

    const oldStr =
      typeof input.oldText === "string"
        ? input.oldText
        : typeof input.old_string === "string"
          ? input.old_string
          : typeof input.Target === "string"
            ? input.Target
            : null;
    const newStr =
      typeof input.newText === "string"
        ? input.newText
        : typeof input.new_string === "string"
          ? input.new_string
          : typeof input.Replacement === "string"
            ? input.Replacement
            : null;

    if (oldStr !== null && newStr !== null) {
      const patch = buildCompactPatch(oldStr, newStr, 2);
      return {
        ...(filePath ? { filePath } : {}),
        additions: patch.additions,
        deletions: patch.deletions,
        lines: patch.lines,
      };
    }
  }

  // Writes to internal URIs (`proc://<id>/kill`, `agent://<id>`, `skill://`, `cfg://`…) are
  // control signals or resource updates, not workspace files: never render a file diff.
  if (kind === "write" && !(filePath && /^(?!file:\/\/)[a-z][a-z0-9+.-]*:\/\//i.test(filePath.trim()))) {
    const content =
      typeof input.content === "string"
        ? input.content
        : typeof input.Content === "string"
          ? input.Content
          : null;
    if (content !== null) {
      const rawLines = splitLinesPreserve(content);
      return {
        ...(filePath ? { filePath } : {}),
        additions: rawLines.length,
        deletions: 0,
        lines: rawLines.map((l) => ({ kind: "add" as const, content: l })),
        isFullWrite: true,
      };
    }
  }

  return null;
}

export interface FileDiffStat {
  readonly additions: number;
  readonly deletions: number;
}

/**
 * Aggregates per-file `+additions / -deletions` across a turn's tool invocations
 * so the Changed Files card can display `+12 −3` immediately in the stream.
 */
export function computeTurnFileStats(
  toolCalls: readonly ToolCallItem[],
): ReadonlyMap<string, FileDiffStat> {
  const map = new Map<string, FileDiffStat>();
  const addStat = (rawPath: string, add: number, del: number) => {
    const clean = rawPath.trim().replace(/#[a-fA-F0-9]{4}$/, "").trim();
    if (!clean || (add === 0 && del === 0)) return;
    const prev = map.get(clean) ?? { additions: 0, deletions: 0 };
    map.set(clean, {
      additions: prev.additions + add,
      deletions: prev.deletions + del,
    });
  };
  for (const tc of toolCalls) {
    if (tc.status === "error") continue;
    const outText =
      tc.output !== undefined ? extractToolOutput(tc.output, "edit").text : "";
    if (outText) {
      let matchedMulti = false;
      const headerRe = /^\[([^\]\r\n]+?)\]\s+\(\+(\d+)\s+-(\d+)\)\s*$/gm;
      for (const m of outText.matchAll(headerRe)) {
        const bracket = m[1]!;
        const arrowIdx = bracket.indexOf("->");
        const targetPath =
          arrowIdx >= 0 ? bracket.slice(arrowIdx + 2) : bracket;
        addStat(
          targetPath,
          Number.parseInt(m[2]!, 10) || 0,
          Number.parseInt(m[3]!, 10) || 0,
        );
        matchedMulti = true;
      }
      if (matchedMulti) continue;
    }
    const info = extractToolEditInfo(tc.name, tc.input, tc.output);
    if (!info?.filePath) continue;
    addStat(info.filePath, info.additions, info.deletions);
  }
  return map;
}

export function lookupFileStat(
  stats: ReadonlyMap<string, FileDiffStat>,
  filePath: string,
): FileDiffStat | undefined {
  const direct = stats.get(filePath);
  if (direct) return direct;
  for (const [k, v] of stats) {
    if (k.endsWith(`/${filePath}`) || filePath.endsWith(`/${k}`)) {
      return v;
    }
  }
  return undefined;
}

export function extractCompactArgs(
  rawName: string,
  input: unknown,
): ReadonlyArray<{ readonly key: string; readonly value: string }> {
  if (!isRecord(input)) return [];
  const { kind } = classifyTool(rawName);
  const omitKeys = new Set<string>();
  if (kind === "edit" || kind === "write") {
    for (const k of [
      "oldText",
      "newText",
      "old_string",
      "new_string",
      "Target",
      "Replacement",
      "edits",
      "patch",
      "content",
      "Content",
    ]) {
      omitKeys.add(k);
    }
  }
  if (kind === "bash") {
    for (const k of ["command", "CommandLine", "cmd", "code"]) {
      omitKeys.add(k);
    }
  }
  if (kind === "subagent") {
    omitKeys.add("tasks");
    omitKeys.add("outputSchema");
  }

  const pairs: Array<{ key: string; value: string }> = [];
  for (const [k, v] of Object.entries(input)) {
    if (omitKeys.has(k) || v === undefined || v === null || v === "") continue;
    const str =
      typeof v === "string"
        ? v
        : typeof v === "number" || typeof v === "boolean"
          ? String(v)
          : JSON.stringify(v);
    if (!str) continue;
    pairs.push({
      key: k,
      value: str.length > 140 ? `${str.slice(0, 140)}…` : str,
    });
  }
  return pairs;
}

export function formatDuration(ms: number): string {
  const clamped = Math.max(0, Math.round(ms));
  if (clamped < 1000) {
    return `${Math.max(1, clamped)}ms`;
  }
  const secs = clamped / 1000;
  if (secs < 10) {
    return `${secs.toFixed(1)}s`;
  }
  if (secs < 60) {
    return `${Math.round(secs)}s`;
  }
  const mins = Math.floor(secs / 60);
  const remSecs = Math.floor(secs % 60);
  return `${mins}m ${String(remSecs).padStart(2, "0")}s`;
}

/**
 * Calm human-readable elapsed duration for compact stream summaries
 * (e.g. `<1s`, `12s`, `1m 4s`, `5m`).
 */
export function formatCompactWorkDuration(ms: number): string {
  const clamped = Math.max(0, Math.round(ms));
  if (clamped < 1000) {
    return "<1s";
  }
  const totalSecs = Math.round(clamped / 1000);
  if (totalSecs < 60) {
    return `${totalSecs}s`;
  }
  const mins = Math.floor(totalSecs / 60);
  const remSecs = totalSecs % 60;
  if (remSecs === 0 || mins >= 10) {
    return `${mins}m`;
  }
  return `${mins}m ${remSecs}s`;
}

export interface ParsedReadCodeLine {
  readonly lineNumber: number;
  readonly content: string;
}

export interface ParsedReadCode {
  readonly lines: readonly ParsedReadCodeLine[];
  readonly pureCode: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly notice?: string;
}

const READ_HEADER_TAG_RE = /^\[.+?#[a-fA-F0-9]{4}\](?:\s+\([^)]+\))*$/;
const READ_NOTICE_RE = /^(?:\[(?:Showing lines|Truncated|Output truncated|\.\.\.)[^\]]*\]|\.\.\.\s+truncated\b.*)$/i;
const NUMBERED_LINE_RE = /^\s*(\d+)(?:[:#][A-Za-z0-9]{1,4}\||[→\t]|\s*\|\s?|: )(.*)$/;

/**
 * Parses `read` tool output into structured line-numbered source code so syntax
 * highlighters receive pure code without line-number prefixes or trailing notices.
 */
export function parseReadCodeOutput(
  text: string,
  defaultStartLine = 1,
): ParsedReadCode {
  const baseStart = Math.max(1, Math.floor(defaultStartLine || 1));
  const rawLines = text.replace(/\r\n/g, "\n").split("\n");

  if (rawLines.length > 0 && READ_HEADER_TAG_RE.test(rawLines[0]!.trim())) {
    rawLines.shift();
  }

  let notice: string | undefined;
  while (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
    rawLines.pop();
  }
  if (rawLines.length > 0) {
    const tail = rawLines[rawLines.length - 1]!.trim();
    if (READ_NOTICE_RE.test(tail)) {
      notice = tail.startsWith("[") && tail.endsWith("]")
        ? tail.slice(1, -1).trim()
        : tail;
      rawLines.pop();
      while (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
        rawLines.pop();
      }
    }
  }

  let nonEmptyCount = 0;
  let numberedCount = 0;
  for (const line of rawLines) {
    if (line.trim().length === 0) continue;
    nonEmptyCount++;
    if (NUMBERED_LINE_RE.test(line)) {
      numberedCount++;
    }
  }

  const hasLinePrefixes =
    nonEmptyCount > 0 && numberedCount / nonEmptyCount >= 0.6;

  const lines: ParsedReadCodeLine[] = [];
  let runningNum = baseStart;
  for (const raw of rawLines) {
    if (hasLinePrefixes) {
      const m = NUMBERED_LINE_RE.exec(raw);
      if (m) {
        const num = Number.parseInt(m[1]!, 10);
        runningNum = Number.isFinite(num) && num > 0 ? num : runningNum;
        lines.push({ lineNumber: runningNum, content: m[2] ?? "" });
        runningNum++;
        continue;
      }
    }
    lines.push({ lineNumber: runningNum, content: raw });
    runningNum++;
  }

  const startLine = lines[0]?.lineNumber ?? baseStart;
  const endLine = lines[lines.length - 1]?.lineNumber ?? startLine;

  return {
    lines,
    pureCode: lines.map((l) => l.content).join("\n"),
    startLine,
    endLine,
    ...(notice ? { notice } : {}),
  };
}

export interface BashOutputProgress {
  readonly lineCount: number;
  readonly lastLine: string | null;
  readonly lastLineNumber: number;
  readonly tailLines: readonly ParsedReadCodeLine[];
}

/**
 * Extracts live execution line progress & tail lines from bash tool output.
 */
export function extractBashProgress(
  output: unknown,
  tailLimit = 3,
): BashOutputProgress | null {
  const info = extractToolOutput(output, "bash");
  if (info.kind === "empty" || !info.text) {
    return null;
  }
  const text = info.text;
  // Fast O(N) newline scan + backward tail slice avoids splitting 200KB streaming
  // stdout buffers into thousands of line substrings on every 32ms rAF frame.
  let lineCount = 1;
  let searchPos = 0;
  while (true) {
    const nl = text.indexOf("\n", searchPos);
    if (nl === -1) break;
    lineCount += 1;
    searchPos = nl + 1;
  }

  const keep = Math.max(1, tailLimit);
  let tailStartPos = text.length;
  let linesFound = 0;
  while (linesFound < keep && tailStartPos > 0) {
    const prevNl = text.lastIndexOf("\n", tailStartPos - 1);
    if (prevNl === -1) {
      tailStartPos = 0;
      break;
    }
    linesFound += 1;
    tailStartPos = prevNl;
  }
  const firstTailIdx =
    tailStartPos === 0 && linesFound < keep ? 0 : lineCount - keep;
  const rawTail =
    tailStartPos === 0 && linesFound < keep
      ? text.split("\n")
      : text.slice(tailStartPos + 1).split("\n");
  const tailLines: ParsedReadCodeLine[] = [];
  for (let i = 0; i < rawTail.length; i++) {
    tailLines.push({
      lineNumber: firstTailIdx + i + 1,
      content: rawTail[i]!,
    });
  }

  let lastLine: string | null = null;
  let lastLineNumber = lineCount;
  // Walk backwards across lines without splitting the entire string
  let lineEnd = text.length;
  let curLineNum = lineCount;
  while (curLineNum >= 1) {
    const prevNl = lineEnd > 0 ? text.lastIndexOf("\n", lineEnd - 1) : -1;
    const lineStart = prevNl === -1 ? 0 : prevNl + 1;
    const trimmed = text.slice(lineStart, lineEnd).trim();
    if (trimmed.length > 0) {
      lastLine = trimmed;
      lastLineNumber = curLineNum;
      break;
    }
    if (prevNl === -1) break;
    lineEnd = prevNl;
    curLineNum -= 1;
  }

  return {
    lineCount,
    lastLine,
    lastLineNumber,
    tailLines,
  };
}
