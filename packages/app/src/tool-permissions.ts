import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type {
  RuntimeSessionTool,
  ToolClass,
  ToolPermissionEvaluator,
  ToolPermissionRequest,
} from "@mira/runtime-api";
import {
  shellAnalysis,
  shellCommandsOf,
  unverifiableShellReason,
} from "./powershell-analysis.ts";
import { shellDialect } from "./shell.ts";

export type HardGateCategory =
  | "protected-branch"
  | "publish-release-deploy"
  | "secret-read"
  | "remote-db-mutation"
  | "outside-delete"
  | "k8s-destructive"
  | "privacy-loosen"
  | "custom-hard-gate";

const PRIVACY_LOOSEN_REASON_ZH =
  "隐私脱敏是出站安全边界：关闭脱敏、关闭某类保护、把某类改为仅提醒或不处理、让服务商停止脱敏、查看被脱敏的原文、清空脱敏记录，或改写本机脱敏数据，都必须由你本人确认";

const PRIVACY_FALSEY: Readonly<Record<string, true>> = {
  false: true,
  "0": true,
  off: true,
  no: true,
};
const PRIVACY_TOGGLE_FLAGS = ["enabled", "secrets", "personal"] as const;
const PRIVACY_COMMAND_HINT_RE = /privacy|config\.ya?ml|MIRA_HOME|\.mira[\\/]/i;
/** Narrower: a project's own `config.yml` must not stop a full-speed session. */
const PRIVACY_STORE_HINT_RE = /privacy|MIRA_HOME|\.mira(?![\w-])/i;
const PRIVACY_WRITE_SHAPE_RE =
  /(?:^|[^>|])>>?\s*\S|\btee\b|\bsed\b[^|;&]*\s-[a-z]*i|\b(?:rm|mv|cp|truncate|dd|install|ln)\b|\bperl\b[^|;&]*\s-[a-z]*i/i;
// Strip only provably harmless redirections (/dev/null discards and fd dup/close) before checking
// write shapes. Fail closed: require strict shell boundaries (never \s, which matches NBSP/\r,
// and never a preceding >/< so `>2>&1` or `>1>/dev/null` cannot be hollowed out) so word
// continuations like /dev/null/../x, /dev/null$X, quotes, or backticks remain gated.
const PRIVACY_HARMLESS_REDIR_RE =
  /(?<=^|[ \t\n;|&()])(?:(?:\d+|&)?(?:>>|>&|>)[ \t]*\/dev\/null|\d*>&(?:\d+|-))(?=$|[ \t\n;|&)<>])/g;

function miraHomePath(): string {
  return process.env.MIRA_HOME?.trim() || path.join(os.homedir(), ".mira");
}

/** True when the text names the privacy data directory or the global config file. */
function mentionsPrivacyStore(raw: string): boolean {
  // Windows paths are case-insensitive and accept either separator.
  const windows = process.platform === "win32";
  const text = windows ? raw.replace(/\\/g, "/").toLowerCase() : raw;
  const home = windows ? miraHomePath().replace(/\\/g, "/").toLowerCase() : miraHomePath();
  const bases = [home, "~/.mira", windows ? "$mira_home" : "$MIRA_HOME", windows ? "${mira_home}" : "${MIRA_HOME}", "~"];
  if (/(?:^|[^A-Za-z0-9_-])\.mira[\\/](?:privacy\b|config\.ya?ml)/.test(text)) return true;
  return bases.some((base) => {
    const dir = `${base.replace(/\/+$/, "")}/privacy`;
    const cfg = `${base.replace(/\/+$/, "")}/config.yml`;
    return text.includes(dir) || text.includes(cfg) || text.includes(cfg.replace(/\.yml$/, ".yaml"));
  });
}

function isFalseyToken(token: string | undefined): boolean {
  if (token === undefined) return false;
  return PRIVACY_FALSEY[token.trim().replace(/^['"]|['"]$/g, "").toLowerCase()] === true;
}

/** `mira privacy <args...>`: does it weaken protection? Unknown mutations fail closed. */
function privacyArgsLoosen(args: readonly string[]): boolean {
  const positional = args.filter((a) => !a.startsWith("-"));
  const sub = positional[0];
  switch (sub) {
    case "set": {
      for (let i = 0; i < args.length; i += 1) {
        const token = args[i]!;
        const long = /^--([a-z-]+)(?:=(.*))?$/.exec(token);
        if (!long) continue;
        const name = long[1]!;
        if (name.startsWith("no-") && (PRIVACY_TOGGLE_FLAGS as readonly string[]).includes(name.slice(3))) {
          return true;
        }
        if (name === "kinds" || name === "providers") return true;
        if ((PRIVACY_TOGGLE_FLAGS as readonly string[]).includes(name)) {
          if (long[2] !== undefined ? isFalseyToken(long[2]) : isFalseyToken(args[i + 1])) {
            return true;
          }
        }
      }
      return false;
    }
    case "kind":
      return positional[1] === "set" && (positional[3] === "warn" || positional[3] === "off");
    case "provider":
      return positional[1] === "set" && positional[3] === "off";
    case "list": {
      const op = positional[1];
      const list = positional[2];
      return (
        op === "reveal" || (op === "add" && list === "allow") || (op === "remove" && list === "terms")
      );
    }
    // Reveals a real value, stops masking one, or deletes the audit trail.
    case "record":
      return true;
    case "model":
      return (
        positional[1] === "remove" ||
        (positional[1] === "set" &&
          args.some((a) => a === "--no-enabled" || isFalseyToken(a.replace(/^--enabled=/, ""))))
      );
    case "reset":
      return true;
    default:
      return false;
  }
}

/** `mira config set|unset|reset <privacy.*>`: does it weaken protection? */
function configArgsLoosen(args: readonly string[]): boolean {
  const positional = args.filter((a) => !a.startsWith("-"));
  const sub = positional[0];
  if (sub !== "set" && sub !== "unset" && sub !== "reset") return false;
  const keyIndex = positional.findIndex((a) => a === "privacy" || a.startsWith("privacy."));
  if (keyIndex < 0) return false;
  if (sub === "reset") return true;
  const key = positional[keyIndex]!;
  if (key === "privacy" || key === "privacy.kinds" || key === "privacy.providers") return true;
  if (sub === "unset") return true;
  const value = positional[keyIndex + 1];
  if (value === undefined) return true;
  return value.trim().replace(/^['"]|['"]$/g, "").toLowerCase() !== "true";
}

function privacySegmentLoosens(seg: string, depth: number): boolean {
  if (mentionsPrivacyStore(seg) && PRIVACY_WRITE_SHAPE_RE.test(seg.replace(PRIVACY_HARMLESS_REDIR_RE, " "))) {
    return true;
  }
  const tokens = stripLeadingEnvAndWrappers(tokenizeShellSegment(seg));
  const miraIndex = tokens.findIndex((t) => {
    const base = path.basename(t).toLowerCase();
    return base === "mira" || base === "mira-dev";
  });
  if (miraIndex >= 0) {
    const args = tokens.slice(miraIndex + 1);
    const domain = args[0] ? path.basename(args[0]).toLowerCase() : "";
    if (domain === "privacy" && privacyArgsLoosen(args.slice(1))) return true;
    if (domain === "config" && configArgsLoosen(args.slice(1))) return true;
  }
  if (depth >= 3) return false;
  return extractEmbeddedCommands(seg).some((inner) => privacySegmentLoosens(inner.text, depth + 1));
}

/**
 * The `privacy-loosen` hard gate: weakening outbound masking must always be confirmed by the
 * user, in every permission mode (turbo, away, auto). Strengthening is handled as a normal
 * approval, not a hard gate.
 */
export function matchPrivacyLoosen(req: HardGateRequest): HardGateMatch {
  const toolLower = req.toolName.trim().toLowerCase();
  if (toolLower === "privacy" && req.input?.action === "loosen") {
    return { gated: true, category: "privacy-loosen", reason: PRIVACY_LOOSEN_REASON_ZH };
  }
  if (
    (toolLower === "write" || toolLower === "edit" || toolLower === "ast_edit" || toolLower === "multiedit") &&
    extractTargetPaths(req.input).some(mentionsPrivacyStore)
  ) {
    return { gated: true, category: "privacy-loosen", reason: PRIVACY_LOOSEN_REASON_ZH };
  }
  const shellText = extractShellPayload(req.input);
  if (!shellText || !PRIVACY_COMMAND_HINT_RE.test(shellText)) return { gated: false };
  const hit = splitShellSegments(shellText).some((seg) => privacySegmentLoosens(seg, 0));
  return hit ? { gated: true, category: "privacy-loosen", reason: PRIVACY_LOOSEN_REASON_ZH } : { gated: false };
}


export interface CustomHardGateRule {
  readonly id?: string;
  /** Tool name pattern: exact match, glob with `*`, or `/regex/flags`. */
  readonly tool?: string;
  /** Command/input matcher: case-insensitive substring or `/regex/flags`. */
  readonly command?: string;
  /** Explicit regex source matched against shell command text or serialized tool input. */
  readonly pattern?: string;
  /** Human-readable explanation shown on the userOnly approval card. */
  readonly reason?: string;
}

export interface HardGateMatch {
  readonly gated: boolean;
  readonly category?: HardGateCategory;
  readonly reason?: string;
  readonly ruleId?: string;
}

export type HardGateRequest = Pick<ToolPermissionRequest, "toolName" | "input"> &
  Partial<
    Pick<
      ToolPermissionRequest,
      "cwd" | "allowedWriteRoots" | "toolClass" | "mode" | "sessionBranches"
    >
  > & {
    readonly customHardGates?: readonly CustomHardGateRule[];
  };

interface HardGateShellContext {
  readonly cwd: string;
  readonly allowedWriteRoots: readonly string[];
  readonly toolName?: string;
  readonly customHardGates?: readonly CustomHardGateRule[];
  readonly sessionBranches?: readonly string[];
  readonly currentDir?: string;
  readonly cwdUntrusted?: boolean;
}

export interface DangerousCommandContext {
  readonly cwd?: string;
  readonly allowedWriteRoots?: readonly string[];
}

export interface DiscoverWorktreeWriteRootsOptions {
  /** Additional Mira worktree directories (e.g. configured global/project worktreeDir). */
  readonly miraWorktreeDirs?: readonly string[];
  /** Bypass the short-lived cache (e.g. when a write target misses cached roots). */
  readonly bypassCache?: boolean;
}

const WORKTREE_ROOTS_CACHE_TTL_MS = 30_000;
const WORKTREE_ROOTS_CACHE_MAX_ENTRIES = 256;
const worktreeRootsCache = new Map<
  string,
  { readonly at: number; readonly roots: readonly string[] }
>();

/**
 * Discovers writable git worktree roots for `cwd`:
 * - Every `worktree <path>` from `git worktree list --porcelain` of `cwd`'s repo
 * - The repo's sibling `<repo>-worktrees` directory (covering `<repo>-worktrees/*`)
 * - Any configured / default Mira worktree directories passed in `options.miraWorktreeDirs`
 */
export function discoverGitWorktreeWriteRoots(
  cwd: string,
  options?: DiscoverWorktreeWriteRootsOptions,
): readonly string[] {
  const resolvedCwd = path.resolve(cwd);
  const now = Date.now();
  const cached = !options?.bypassCache
    ? worktreeRootsCache.get(resolvedCwd)
    : undefined;
  const roots = new Set<string>();

  if (cached && now - cached.at < WORKTREE_ROOTS_CACHE_TTL_MS) {
    for (const r of cached.roots) roots.add(r);
  } else {
    const discovered: string[] = [];
    let mainRepoRoot: string | undefined;
    try {
      const stdout = execFileSync(
        "git",
        ["-C", resolvedCwd, "worktree", "list", "--porcelain"],
        {
          encoding: "utf8",
          timeout: 1_500,
          stdio: ["ignore", "pipe", "ignore"],
        },
      );
      for (const rawLine of stdout.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (line.startsWith("worktree ")) {
          const wtPath = line.slice("worktree ".length).trim();
          if (wtPath) {
            const absWt = path.resolve(wtPath);
            discovered.push(absWt);
            if (!mainRepoRoot) {
              mainRepoRoot = absWt;
            }
          }
        }
      }
    } catch {
      // Not a git repository or git unavailable
    }

    const baseRepo = mainRepoRoot ?? resolvedCwd;
    const repoName = path.basename(baseRepo);
    const repoParent = path.dirname(baseRepo);
    if (repoName && repoParent && repoParent !== baseRepo) {
      discovered.push(path.join(repoParent, `${repoName}-worktrees`));
    }

    if (
      !worktreeRootsCache.has(resolvedCwd) &&
      worktreeRootsCache.size >= WORKTREE_ROOTS_CACHE_MAX_ENTRIES
    ) {
      const oldest = worktreeRootsCache.keys().next().value;
      if (oldest !== undefined) worktreeRootsCache.delete(oldest);
    }
    worktreeRootsCache.set(resolvedCwd, { at: now, roots: discovered });
    for (const r of discovered) roots.add(r);
  }

  if (options?.miraWorktreeDirs) {
    for (const dir of options.miraWorktreeDirs) {
      if (dir && dir.trim()) {
        roots.add(path.resolve(dir.trim()));
      }
    }
  }

  return [...roots];
}

export function extractTargetPaths(
  input: Readonly<Record<string, unknown>>,
): string[] {
  const paths: string[] = [];
  for (const key of [
    "path",
    "Path",
    "file_path",
    "filePath",
    "FilePath",
    "target_file",
    "targetFile",
    "TargetFile",
    "rename",
    "Rename",
    "move",
    "Move",
    "destination",
    "Destination",
    "dest",
    "Dest",
  ]) {
    const val = input[key];
    if (typeof val === "string" && val.trim().length > 0) {
      paths.push(val.trim());
    }
  }
  for (const listKey of ["paths", "Paths"] as const) {
    const list = input[listKey];
    if (Array.isArray(list)) {
      for (const item of list) {
        if (typeof item === "string" && item.trim().length > 0) {
          paths.push(item.trim());
        }
      }
    }
  }
  for (const editsKey of ["edits", "Edits"] as const) {
    const edits = input[editsKey];
    if (Array.isArray(edits)) {
      for (const edit of edits) {
        if (edit && typeof edit === "object") {
          const rec = edit as Record<string, unknown>;
          for (const k of [
            "path",
            "Path",
            "file_path",
            "filePath",
            "FilePath",
            "target_file",
            "targetFile",
            "TargetFile",
            "rename",
            "Rename",
            "move",
            "Move",
          ]) {
            const p = rec[k];
            if (typeof p === "string" && p.trim().length > 0) {
              paths.push(p.trim());
            }
          }
        }
      }
    }
  }
  for (const patchKey of ["patch", "input", "diff"]) {
    const rawPatch = input[patchKey];
    if (typeof rawPatch === "string" && rawPatch.trim().length > 0) {
      extractPatchEmbeddedPaths(rawPatch, paths);
    }
  }
  return paths;
}

const PATCH_HEADER_PATH_RE = /^\s*\[([^\]#\r\n]+?)(?:#[a-fA-F0-9]{4})?\]\s*$/gm;
const PATCH_MV_DIRECTIVE_RE = /^\s*MV\s+(.+?)\s*$/gim;
const APPLY_PATCH_FILE_RE =
  /^\s*\*\*\*\s+(?:Update File|Add File|Delete File|Move to):\s*(.+?)\s*$/gim;
const UNIFIED_DIFF_PLUS_RE = /^\+\+\+\s+(?:b\/)?([^\t\r\n]+)$/gm;

function extractPatchEmbeddedPaths(patchText: string, out: string[]): void {
  for (const m of patchText.matchAll(PATCH_HEADER_PATH_RE)) {
    const candidate = m[1]?.trim();
    if (candidate) out.push(candidate);
  }
  for (const m of patchText.matchAll(PATCH_MV_DIRECTIVE_RE)) {
    const candidate = m[1]?.trim();
    if (candidate) out.push(candidate);
  }
  for (const m of patchText.matchAll(APPLY_PATCH_FILE_RE)) {
    const candidate = m[1]?.trim();
    if (candidate && candidate !== "/dev/null") out.push(candidate);
  }
  for (const m of patchText.matchAll(UNIFIED_DIFF_PLUS_RE)) {
    const candidate = m[1]?.trim();
    if (candidate && candidate !== "/dev/null") out.push(candidate);
  }
}

/**
 * Resolves `targetPath` through symlinks by calling `fs.realpathSync` on the
 * target itself or, if it does not exist yet, on its nearest existing ancestor
 * directory and re-appending the remaining relative segments.
 */
export function resolveRealPathOrAncestor(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  const tailSegments: string[] = [];
  let cur = resolved;

  while (true) {
    try {
      const real = fs.realpathSync(cur);
      return tailSegments.length > 0
        ? path.join(real, ...tailSegments.reverse())
        : real;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) {
        return resolved;
      }
      tailSegments.push(path.basename(cur));
      cur = parent;
    }
  }
}

function isSensitiveRelativePath(rel: string, fullTarget: string): boolean {
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    return true;
  }
  // NTFS resolves `.GIT` and `.ENV` to the protected entries.
  const windows = process.platform === "win32";
  const segments = (windows ? rel.toLowerCase() : rel).split(path.sep);
  if (segments.includes(".git")) {
    return true;
  }
  const base = windows ? path.basename(fullTarget).toLowerCase() : path.basename(fullTarget);
  if (base === ".env" || base.startsWith(".env.")) {
    return true;
  }
  return false;
}

export function isPathInsideAllowedRoot(
  allowedRoot: string,
  resolvedTarget: string,
): boolean {
  const lexicalRoot = path.resolve(allowedRoot);
  const lexicalTarget = path.resolve(resolvedTarget);
  const lexicalRel = path.relative(lexicalRoot, lexicalTarget);
  if (isSensitiveRelativePath(lexicalRel, lexicalTarget)) {
    return false;
  }

  const realRoot = resolveRealPathOrAncestor(lexicalRoot);
  const realTarget = resolveRealPathOrAncestor(lexicalTarget);
  const realRel = path.relative(realRoot, realTarget);
  if (isSensitiveRelativePath(realRel, realTarget)) {
    return false;
  }
  return true;
}

/**
 * Checks whether `resolvedTarget` is strictly inside `allowedRoot` for deletion
 * purposes (permits removing subdirectories containing `.git`, e.g. worktrees
 * or temporary clones, but never allows deleting `allowedRoot` itself or escaping it).
 */
function isPathStrictlyInsideDeleteRoot(
  allowedRoot: string,
  resolvedTarget: string,
): boolean {
  const lexicalRoot = path.resolve(allowedRoot);
  const lexicalTarget = path.resolve(resolvedTarget);
  const lexicalRel = path.relative(lexicalRoot, lexicalTarget);
  if (!lexicalRel || lexicalRel.startsWith("..") || path.isAbsolute(lexicalRel)) {
    return false;
  }

  const realRoot = resolveRealPathOrAncestor(lexicalRoot);
  const realTarget = resolveRealPathOrAncestor(lexicalTarget);
  const realRel = path.relative(realRoot, realTarget);
  if (!realRel || realRel.startsWith("..") || path.isAbsolute(realRel)) {
    return false;
  }
  return true;
}

export function isConfinedWorkspaceWrite(
  cwd: string,
  allowedWriteRoots: readonly string[],
  input: Readonly<Record<string, unknown>>,
): boolean {
  const targets = extractTargetPaths(input);
  if (targets.length === 0) {
    return false;
  }
  const baseRoot = path.resolve(cwd);
  const allRoots = [baseRoot, ...allowedWriteRoots.map((r) => path.resolve(r))];
  for (const rawTarget of targets) {
    const resolved = path.resolve(baseRoot, rawTarget);
    if (!allRoots.some((allowed) => isPathInsideAllowedRoot(allowed, resolved))) {
      return false;
    }
  }
  return true;
}

/**
 * Resolve the effective `ToolClass` of a `RuntimeSessionTool` for a given call input.
 */
export function resolveToolClass(
  tool: Pick<RuntimeSessionTool, "toolClass" | "readOnlyHint">,
  input: Readonly<Record<string, unknown>>,
): ToolClass | undefined {
  if (typeof tool.toolClass === "function") {
    return tool.toolClass(input);
  }
  if (tool.toolClass) {
    return tool.toolClass;
  }
  if (tool.readOnlyHint === true) {
    return "read-only";
  }
  return undefined;
}

/**
 * Strips non-interpreter heredoc bodies (`<<EOF ... EOF`, `<<'EOF'`, `<<"EOF"`, `<<-EOF`,
 * `<<E'O'F`) from a shell command so text inside data heredoc payloads (PR descriptions,
 * markdown docs, `cat <<EOF`) is not misparsed as executable shell segments.
 *
 * Security invariants:
 * - If the heredoc is fed into a script interpreter (`sh`, `bash`, `python`, `node`, `bun`, etc.),
 *   the body is KEPT so it is scanned normally.
  * - DB client heredocs keep their payload attached to the client command so host targets
  *   and destructive SQL/statements are inspected together (e.g. `mysql -h prod <<'SQL'`).
  *   The payload is inserted right after the `<<DELIM` token so trailing pipes/separators
  *   stay outside the client segment.
 * - Unclosed heredocs keep their original text (never silently truncated).
 * - `#` comments and `$((...))` arithmetic expressions (`<<` bitshift) are skipped.
 */
function foldShellLineContinuations(text: string): string {
  if (!text.includes("\\\n") && !text.includes("\\\r\n")) return text;
  let out = "";
  let quote: "'" | '"' | null = null;
  let ansiSingleQuote = false;
  let paramBraceDepth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote === "'") {
      if (ansiSingleQuote && ch === "\\" && i + 1 < text.length) {
        out += ch + text[++i]!;
        continue;
      }
      if (ch === "'") {
        quote = null;
        ansiSingleQuote = false;
      }
      out += ch;
      continue;
    }
    // `#` comments outside quotes never continue onto the next line via trailing `\`
    if (
      quote === null &&
      paramBraceDepth === 0 &&
      ch === "#" &&
      (out.length === 0 || /[\s;|&(]/.test(out[out.length - 1]!))
    ) {
      const nl = text.indexOf("\n", i);
      if (nl === -1) return out + text.slice(i);
      out += text.slice(i, nl + 1);
      i = nl;
      continue;
    }
    if (ch === "\\") {
      if (text[i + 1] === "\n") {
        i++;
      } else if (text[i + 1] === "\r" && text[i + 2] === "\n") {
        i += 2;
      } else {
        out += i + 1 < text.length ? ch + text[++i]! : ch;
      }
      continue;
    }
    if (quote === null) {
      if (ch === "$" && text[i + 1] === "{") {
        paramBraceDepth++;
        out += "${";
        i++;
        continue;
      }
      if (paramBraceDepth > 0 && ch === "}") {
        paramBraceDepth--;
        out += "}";
        continue;
      }
      if (ch === "$" && text[i + 1] === "'") {
        quote = "'";
        ansiSingleQuote = true;
        out += "$'";
        i++;
        continue;
      }
      if (ch === "'" || ch === '"') quote = ch;
    } else if (ch === '"') {
      quote = null;
    }
    out += ch;
  }
  return out;
}

const SIMPLE_C_ESCAPES: Readonly<Record<string, string>> = {
  n: "\n", r: "\r", t: "\t", v: "\v", f: "\f", a: "\x07", b: "\b",
  e: "\x1b", E: "\x1b", "\\": "\\", "'": "'", '"': '"', "?": "?",
};

function decodeOneCStringEscape(
  raw: string,
  slashIndex: number,
  allowLeadingZeroOctal = false,
): { readonly char: string; readonly nextIndex: number } {
  const escIdx = slashIndex + 1;
  if (escIdx >= raw.length) return { char: "\\", nextIndex: slashIndex };
  const esc = raw[escIdx]!;
  const simple = SIMPLE_C_ESCAPES[esc];
  if (simple !== undefined) return { char: simple, nextIndex: escIdx };
  if (esc === "x" || esc === "u" || esc === "U") {
    const maxLen = esc === "x" ? 2 : esc === "u" ? 4 : 8;
    const hex = new RegExp(`^[0-9a-fA-F]{1,${maxLen}}`).exec(
      raw.slice(escIdx + 1, escIdx + 1 + maxLen),
    );
    if (!hex) return { char: `\\${esc}`, nextIndex: escIdx };
    const cp = Number.parseInt(hex[0], 16);
    const char =
      esc === "x"
        ? String.fromCharCode(cp)
        : cp <= 0x10ffff
          ? String.fromCodePoint(cp)
          : `\\${esc}${hex[0]}`;
    return { char, nextIndex: escIdx + hex[0].length };
  }
  if (allowLeadingZeroOctal && esc === "0") {
    const digits = /^[0-7]{0,3}/.exec(raw.slice(escIdx + 1, escIdx + 4))?.[0] ?? "";
    return {
      char: String.fromCharCode(Number.parseInt(digits || "0", 8) & 0xff),
      nextIndex: escIdx + digits.length,
    };
  }
  if (esc >= "0" && esc <= "7") {
    const oct = /^[0-7]{1,3}/.exec(raw.slice(escIdx, escIdx + 3));
    if (oct) {
      return {
        char: String.fromCharCode(Number.parseInt(oct[0], 8) & 0xff),
        nextIndex: escIdx + oct[0].length - 1,
      };
    }
  }
  return { char: `\\${esc}`, nextIndex: escIdx };
}

function decodeShellCStringEscapes(raw: string, allowLeadingZeroOctal = false): string {
  let slash = raw.indexOf("\\");
  if (slash === -1) return raw;
  let out = "";
  let pos = 0;
  while (slash !== -1) {
    if (slash > pos) out += raw.slice(pos, slash);
    const decoded = decodeOneCStringEscape(raw, slash, allowLeadingZeroOctal);
    out += decoded.char;
    pos = decoded.nextIndex + 1;
    slash = raw.indexOf("\\", pos);
  }
  if (pos < raw.length) out += raw.slice(pos);
  return out;
}

function classifyHeredocSegments(
  segments: readonly ShellSegmentDetail[],
): "keep" | "inline" | "strip" {
  const lastSeg = segments.at(-1)?.text ?? "";
  const tokens = stripLeadingEnvAndWrappers(tokenizeShellSegment(lastSeg));
  if (tokens.length === 0) return "strip";
  const cmd = path.basename(tokens[0]!).toLowerCase();
  if (SHELL_INTERPRETERS[cmd] === true) return "inline";
  if (cmd === "ssh" && segmentConsumesShellStdin(lastSeg) === "ssh") return "inline";
  if (SCRIPT_INTERPRETERS.has(cmd)) return "keep";
  if (isDbClientCommand(cmd) || segmentInvokesDbClient(lastSeg)) return "inline";
  return "strip";
}

function heredocPrefixMode(prefix: string): "keep" | "inline" | "strip" {
  // Take the last quote-aware command segment before `<<`; union folded and unfolded
  // line-continuation views so comment/backslash tricks never downgrade to "strip".
  const foldedMode = classifyHeredocSegments(splitShellSegmentsDetailed(prefix, true));
  if (foldedMode === "keep" || !prefix.includes("\\")) return foldedMode;
  const unfoldedMode = classifyHeredocSegments(splitShellSegmentsDetailed(prefix, false));
  if (unfoldedMode === "keep") return "keep";
  return foldedMode === "inline" || unfoldedMode === "inline" ? "inline" : "strip";
}

function segmentInvokesDbClient(segText: string): boolean {
  const tokens = stripLeadingEnvAndWrappers(tokenizeShellSegment(segText));
  const cmd = tokens[0] ? path.basename(tokens[0]).toLowerCase() : "";
  if (isDbClientCommand(cmd)) return true;
  if (cmd !== "ssh" && cmd !== "docker" && cmd !== "docker-compose" && cmd !== "kubectl") {
    return false;
  }
  for (const embedded of extractEmbeddedCommands(segText)) {
    const innerTokens = stripLeadingEnvAndWrappers(tokenizeShellSegment(embedded.text));
    const innerCmd = innerTokens[0]
      ? path.basename(innerTokens[0]).toLowerCase()
      : "";
    if (isDbClientCommand(innerCmd)) return true;
  }
  return false;
}

/**
 * Non-client heredoc/here-string producers that pipe into a DB client (e.g.
 * `cat <<EOF | psql -h prod`) must have their body classified as client input,
 * otherwise the body is stripped before pipeline payload analysis.
 */
function heredocRestConsumerMode(
  cmd: string,
  restStart: number,
  delim: string,
  stripTabs: boolean,
): "inline" | null {
  let pos = restStart;
  let rest = "";
  let lineEnd = restStart;
  while (pos < cmd.length) {
    const nl = cmd.indexOf("\n", pos);
    const end = nl === -1 ? cmd.length : nl;
    const line = cmd.slice(pos, end);
    rest += line;
    lineEnd = end;
    if (line.replace(/\r$/, "").endsWith("\\") && nl !== -1) {
      rest += "\n";
      pos = nl + 1;
      continue;
    }
    break;
  }
  let consumerSource = rest;
  const trimmedRest = rest.trim();
  if (/\|\s*$/.test(trimmedRest) || /&&\s*$/.test(trimmedRest)) {
    // The pipe consumer may start on a line after the heredoc terminator, e.g.
    // `cat <<EOF |\n<body>\nEOF\npsql -h prod`.
    let p = lineEnd;
    if (p < cmd.length && cmd[p] === "\n") p += 1;
    let found = false;
    while (p <= cmd.length) {
      const nl = cmd.indexOf("\n", p);
      const end = nl === -1 ? cmd.length : nl;
      let line = cmd.slice(p, end);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      const candidate = stripTabs ? line.replace(/^\t+/, "") : line;
      p = nl === -1 ? cmd.length : nl + 1;
      if (candidate === delim) {
        found = true;
        break;
      }
      if (nl === -1) break;
    }
    if (found && p <= cmd.length) {
      const nl = cmd.indexOf("\n", p);
      const contEnd = nl === -1 ? cmd.length : nl;
      const cont = cmd.slice(p, contEnd);
      if (cont.trim()) consumerSource = `${rest} ${cont}`;
    }
  }
  if (!consumerSource.includes("|")) return null;
  const segments = splitShellSegmentsDetailed(`true ${consumerSource}`, true);
  for (const seg of segments) {
    if (seg.connector !== "pipe") continue;
    if (segmentInvokesDbClient(seg.text)) return "inline";
    if (segmentConsumesShellStdin(seg.text) !== null) return "inline";
  }
  return null;
}

export function stripHeredocBodies(cmd: string): string {
  if (!cmd.includes("<<")) return cmd;
  let out = "";
  let quote: "'" | '"' | null = null;
  let ansiSingleQuote = false;
  let escaped = false;
  let cmdSubstDepth = 0;
  let arithDepth = 0;
  let paramBraceDepth = 0;
  let lineStart = 0;
  const pending: Array<{
    readonly delim: string;
    readonly stripTabs: boolean;
    readonly mode: "keep" | "inline" | "strip";
    readonly insertAt?: number;
  }> = [];

  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i]!;
    if (escaped) {
      out += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && (quote !== "'" || ansiSingleQuote)) {
      if (cmd[i + 1] === "\r" && cmd[i + 2] === "\n") {
        out += "\\\r\n";
        i += 2;
        continue;
      }
      out += ch;
      escaped = true;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
        ansiSingleQuote = false;
      }
      out += ch;
      continue;
    }

    // Track `$((...))` arithmetic expansion (where `<<` is a bitwise shift, not a heredoc)
    if (ch === "$" && cmd[i + 1] === "(" && cmd[i + 2] === "(") {
      arithDepth += 1;
      out += "$((";
      i += 2;
      continue;
    }
    if (arithDepth > 0 && ch === ")" && cmd[i + 1] === ")") {
      arithDepth -= 1;
      out += "))";
      i += 1;
      continue;
    }

    if (quote === '"') {
      if (ch === "$" && cmd[i + 1] === "(") {
        cmdSubstDepth += 1;
        out += "$(";
        i++;
        continue;
      }
      if (ch === ")" && cmdSubstDepth > 0) {
        cmdSubstDepth -= 1;
        out += ch;
        continue;
      }
      if (ch === '"' && cmdSubstDepth === 0) {
        quote = null;
        out += ch;
        continue;
      }
    } else if (ch === "$" && cmd[i + 1] === "'") {
      quote = "'";
      ansiSingleQuote = true;
      out += "$'";
      i++;
      continue;
    } else if (ch === "$" && cmd[i + 1] === "{") {
      paramBraceDepth += 1;
      out += "${";
      i++;
      continue;
    } else if (paramBraceDepth > 0 && ch === "}") {
      paramBraceDepth -= 1;
      out += ch;
      continue;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      out += ch;
      continue;
    }

    // Skip `#` comments outside quotes when preceded by line start / whitespace / shell operator
    if (
      quote === null &&
      arithDepth === 0 &&
      paramBraceDepth === 0 &&
      ch === "#" &&
      (i === 0 || /[\s;|&(]/.test(cmd[i - 1]!))
    ) {
      const nl = cmd.indexOf("\n", i);
      if (nl === -1) {
        out += cmd.slice(i);
        break;
      }
      out += cmd.slice(i, nl);
      i = nl - 1;
      continue;
    }

    // Detect heredoc operator `<<` (not `<<<` here-string) when outside single quotes,
    // outside arithmetic expansion, and either outside double quotes or inside `$(...)`.
    if (
      arithDepth === 0 &&
      (quote === null || cmdSubstDepth > 0) &&
      ch === "<" &&
      cmd[i + 1] === "<" &&
      cmd[i + 2] !== "<"
    ) {
      let j = i + 2;
      let stripTabs = false;
      if (cmd[j] === "-") {
        stripTabs = true;
        j++;
      }
      while (j < cmd.length && (cmd[j] === " " || cmd[j] === "\t")) j++;
      // Parse full delimiter word, stripping quotes and backslash escapes across the word (e.g. <<E'O'F)
      let delim = "";
      let dQuote: "'" | '"' | null = null;
      while (j < cmd.length) {
        const dc = cmd[j]!;
        if (dQuote === "'") {
          if (dc === "'") {
            dQuote = null;
          } else {
            delim += dc;
          }
          j++;
          continue;
        }
        if (dQuote === '"') {
          if (dc === "\\" && j + 1 < cmd.length) {
            delim += cmd[j + 1]!;
            j += 2;
            continue;
          }
          if (dc === '"') {
            dQuote = null;
          } else {
            delim += dc;
          }
          j++;
          continue;
        }
        if (dc === "\n" || dc === "\r" || /[\s;|&<>()]/.test(dc)) {
          break;
        }
        if (dc === "'" || dc === '"') {
          dQuote = dc;
          j++;
          continue;
        }
        if (dc === "\\" && j + 1 < cmd.length && cmd[j + 1] !== "\n") {
          delim += cmd[j + 1]!;
          j += 2;
          continue;
        }
        delim += dc;
        j++;
      }
      if (delim.length > 0 && dQuote === null) {
        let mode = heredocPrefixMode(cmd.slice(lineStart, i));
        if (mode === "strip") {
          const restMode = heredocRestConsumerMode(cmd, j, delim, stripTabs);
          if (restMode !== null) mode = restMode;
        }
        out += cmd.slice(i, j);
        const insertAt = mode === "inline" ? out.length : undefined;
        pending.push({ delim, stripTabs, mode, insertAt });
        i = j - 1;
        continue;
      }
    }

    if (ch === "\n") {
      if (pending.length > 0) {
        let pos = i + 1;
        const anyInline = pending.some((doc) => doc.mode === "inline");
        if (!anyInline) out += "\n";
        const inlineInsertions: Array<{ readonly at: number; readonly text: string }> = [];
        while (pending.length > 0 && pos < cmd.length) {
          const curDoc = pending.shift()!;
          const bodyStart = pos;
          let bodyEnd = pos;
          let foundClosing = false;
          while (pos < cmd.length) {
            const lineStartPos = pos;
            const nl = cmd.indexOf("\n", pos);
            const lineEnd = nl === -1 ? cmd.length : nl;
            let line = cmd.slice(pos, lineEnd);
            if (line.endsWith("\r")) line = line.slice(0, -1);
            const candidate = curDoc.stripTabs ? line.replace(/^\t+/, "") : line;
            pos = nl === -1 ? cmd.length : nl + 1;
            if (candidate === curDoc.delim) {
              bodyEnd = lineStartPos;
              foundClosing = true;
              break;
            }
            bodyEnd = pos;
          }
          if (curDoc.mode === "inline") {
            // Insert right after `<<DELIM` so pipes/separators stay outside the DB client segment
            inlineInsertions.push({
              at: curDoc.insertAt ?? out.length,
              text: ` ${quoteShellArg(cmd.slice(bodyStart, bodyEnd))}`,
            });
          } else if (curDoc.mode === "keep" || !foundClosing) {
            // Preserve body for interpreter heredocs OR unclosed heredocs
            out += cmd.slice(bodyStart, pos);
          }
        }
        for (const ins of inlineInsertions.sort((a, b) => b.at - a.at)) {
          out = out.slice(0, ins.at) + ins.text + out.slice(ins.at);
        }
        if (anyInline) out += "\n";
        lineStart = pos;
        i = pos - 1;
        continue;
      }
      lineStart = i + 1;
    }

    out += ch;
  }
  return out;
}

type ShellSegmentConnector = "start" | "pipe" | "other";

interface ShellSegmentDetail {
  readonly text: string;
  readonly connector: ShellSegmentConnector;
}

function splitShellSegmentsDetailed(
  sanitized: string,
  foldContinuations = true,
  commentTails?: string[],
): ShellSegmentDetail[] {
  const folded = foldContinuations
    ? foldShellLineContinuations(sanitized)
    : sanitized;
  const segments: ShellSegmentDetail[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  let ansiSingleQuote = false;
  let escaped = false;
  let paramBraceDepth = 0;
  let pendingConnector: ShellSegmentConnector = "start";

  const flush = (
    nextConnector: ShellSegmentConnector,
    preservePipeOnEmpty = false,
  ): void => {
    const text = cur.trim();
    if (text) {
      segments.push({ text, connector: pendingConnector });
      pendingConnector = nextConnector;
    } else if (
      segments.length > 0 &&
      !(preservePipeOnEmpty && pendingConnector === "pipe")
    ) {
      pendingConnector = nextConnector;
    }
    cur = "";
  };

  for (let i = 0; i < folded.length; i++) {
    const ch = folded[i]!;
    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }
    if (
      ch === "\\" &&
      (quote !== "'" || ansiSingleQuote) &&
      (foldContinuations ||
        (folded[i + 1] !== "\n" && !(folded[i + 1] === "\r" && folded[i + 2] === "\n")))
    ) {
      cur += ch;
      escaped = true;
      continue;
    }
    if (quote) {
      if (quote === "'" && !ansiSingleQuote) {
        const close = folded.indexOf("'", i);
        if (close === -1) {
          cur += folded.slice(i);
          break;
        }
        cur += folded.slice(i, close + 1);
        i = close;
        quote = null;
        continue;
      }
      if (ch === quote) {
        quote = null;
        ansiSingleQuote = false;
      }
      cur += ch;
      continue;
    }
    if (ch === "$" && folded[i + 1] === "{") {
      paramBraceDepth++;
      cur += "${";
      i++;
      continue;
    }
    if (paramBraceDepth > 0 && ch === "}") {
      paramBraceDepth--;
      cur += "}";
      continue;
    }
    if (ch === "$" && folded[i + 1] === "'") {
      quote = "'";
      ansiSingleQuote = true;
      cur += "$'";
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (
      paramBraceDepth === 0 &&
      ch === "#" &&
      (i === 0 || /[\s;|&(]/.test(folded[i - 1]!))
    ) {
      const nl = folded.indexOf("\n", i);
      if (commentTails) {
        const rawComment = (nl === -1 ? folded.slice(i) : folded.slice(i, nl))
          .replace(/^#+/, "")
          .trim();
        if (rawComment && !commentTails.includes(rawComment)) {
          commentTails.push(rawComment);
        }
      }
      if (nl === -1) break;
      i = nl - 1;
      continue;
    }
    const next = folded[i + 1];
    if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
      flush("other");
      i++;
      continue;
    }
    if (ch === "|") {
      flush("pipe");
      if (next === "&") {
        i++;
      }
      continue;
    }
    if (ch === "&") {
      const prev = i > 0 ? folded[i - 1] : "";
      if (prev !== ">" && prev !== "<" && next !== ">") {
        flush("other");
        continue;
      }
    }
    if (ch === ";") {
      flush("other");
      continue;
    }
    if (ch === "\n") {
      flush("other", true);
      continue;
    }
    cur += ch;
  }
  flush("other");
  return segments;
}

function splitShellSegments(cmd: string, foldContinuations = true): string[] {
  return splitShellSegmentsDetailed(stripHeredocBodies(cmd), foldContinuations).map(
    (segment) => segment.text,
  );
}

let lastTokenizedSeg = "";
let lastTokenizedTokens: string[] = [];
let lastTokenizedRawTokens: string[] = [];

function tokenizeShellSegment(segment: string): string[] {
  if (segment === lastTokenizedSeg) return lastTokenizedTokens;
  const folded = foldShellLineContinuations(segment);
  const tokens: string[] = [];
  const rawTokens: string[] = [];
  let cur = "";
  let rawStart = -1;
  let hasToken = false;
  let quote: "'" | '"' | null = null;
  let escaped = false;
  let arithDepth = 0;

  for (let i = 0; i < folded.length; i++) {
    const ch = folded[i]!;
    if (quote === null) {
      if (escaped) {
        cur += ch;
        hasToken = true;
        escaped = false;
        continue;
      }
      if (ch === "\\") {
        if (!hasToken && rawStart === -1) rawStart = i;
        escaped = true;
        continue;
      }
      if (ch === "$" && folded[i + 1] === "(" && folded[i + 2] === "(") {
        if (!hasToken && rawStart === -1) rawStart = i;
        arithDepth++;
        cur += "$((";
        hasToken = true;
        i += 2;
        continue;
      }
      if (arithDepth > 0 && ch === ")" && folded[i + 1] === ")") {
        if (!hasToken && rawStart === -1) rawStart = i;
        arithDepth--;
        cur += "))";
        hasToken = true;
        i++;
        continue;
      }
      if (arithDepth === 0 && ch === "<" && folded[i + 1] === "<") {
        if (hasToken) {
          tokens.push(cur);
          rawTokens.push(rawStart >= 0 ? folded.slice(rawStart, i) : cur);
          cur = "";
          rawStart = -1;
          hasToken = false;
        } else {
          rawStart = -1;
        }
        const op = folded[i + 2] === "<" ? "<<<" : folded[i + 2] === "-" ? "<<-" : "<<";
        tokens.push(op);
        rawTokens.push(op);
        i += op.length - 1;
        continue;
      }
      if (ch === "$" && folded[i + 1] === "'") {
        if (!hasToken && rawStart === -1) rawStart = i;
        let j = i + 2;
        while (j < folded.length && folded[j] !== "'") {
          j += folded[j] === "\\" && j + 1 < folded.length ? 2 : 1;
        }
        cur += decodeShellCStringEscapes(folded.slice(i + 2, j));
        hasToken = true;
        i = j < folded.length ? j : folded.length - 1;
        continue;
      }
      if (ch === "$" && folded[i + 1] === '"') {
        if (!hasToken && rawStart === -1) rawStart = i;
        quote = '"';
        hasToken = true;
        i++;
        continue;
      }
      if (ch === "'" || ch === '"') {
        if (!hasToken && rawStart === -1) rawStart = i;
        quote = ch;
        hasToken = true;
        continue;
      }
      if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
        if (hasToken) {
          tokens.push(cur);
          rawTokens.push(rawStart >= 0 ? folded.slice(rawStart, i) : cur);
          cur = "";
          rawStart = -1;
          hasToken = false;
        } else {
          rawStart = -1;
        }
        continue;
      }
      if (!hasToken && rawStart === -1) rawStart = i;
      cur += ch;
      hasToken = true;
      continue;
    }

    if (quote === "'") {
      const close = folded.indexOf("'", i);
      if (close === -1) {
        cur += folded.slice(i);
        break;
      }
      cur += folded.slice(i, close);
      i = close;
      quote = null;
      continue;
    }

    // Double-quoted POSIX shell string: backslash only escapes `"`, `\`, `$`, and `` ` ``.
    if (ch === "\\") {
      const next = folded[i + 1];
      if (next === '"' || next === "\\" || next === "$" || next === "`") {
        cur += next;
        i++;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === '"') {
      quote = null;
      continue;
    }
    cur += ch;
  }
  if (hasToken) {
    tokens.push(cur);
    rawTokens.push(rawStart >= 0 ? folded.slice(rawStart) : cur);
  }
  lastTokenizedSeg = segment;
  lastTokenizedTokens = tokens;
  lastTokenizedRawTokens = rawTokens;
  return tokens;
}

function tokenizeShellSegmentRaw(segment: string): readonly string[] {
  tokenizeShellSegment(segment);
  return lastTokenizedRawTokens;
}

function stripLeadingEnvAndWrappers(tokens: readonly string[]): readonly string[] {
  let idx = 0;
  while (idx < tokens.length) {
    const tok = tokens[idx]!;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
      idx++;
      continue;
    }
    const base = path.basename(tok).toLowerCase();
    if (base === "rtk" || base === "command" || base === "nohup" || base === "exec") {
      idx++;
      while (idx < tokens.length && tokens[idx]!.startsWith("-")) {
        if (tokens[idx] === "--") {
          idx++;
          break;
        }
        idx++;
      }
      continue;
    }
    if (base === "env") {
      idx++;
      while (idx < tokens.length) {
        const t = tokens[idx]!;
        if (t === "--") {
          idx++;
          break;
        }
        if (t === "-u" || t === "-C" || t === "-S") {
          idx += 2;
          continue;
        }
        if (t.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) {
          idx++;
          continue;
        }
        break;
      }
      continue;
    }
    if (base === "time") {
      idx++;
      while (idx < tokens.length) {
        const t = tokens[idx]!;
        if (t === "--") {
          idx++;
          break;
        }
        if (t === "-f" || t === "-o") {
          idx += 2;
          continue;
        }
        if (t.startsWith("-")) {
          idx++;
          continue;
        }
        break;
      }
      continue;
    }
    if (base === "timeout") {
      idx++;
      while (idx < tokens.length) {
        const t = tokens[idx]!;
        if (t === "--") {
          idx++;
          break;
        }
        if (t === "-k" || t === "-s" || t === "--kill-after" || t === "--signal") {
          idx += 2;
          continue;
        }
        if (t.startsWith("-")) {
          idx++;
          continue;
        }
        break;
      }
      // Skip mandatory duration positional argument (e.g. `30`, `5s`, `1m`)
      if (idx < tokens.length) {
        idx++;
      }
      continue;
    }
    if (base === "sudo") {
      idx++;
      while (idx < tokens.length) {
        const t = tokens[idx]!;
        if (t === "--") {
          idx++;
          break;
        }
        if (t === "-u" || t === "-g" || t === "-C" || t === "-h" || t === "-p" || t === "-r" || t === "-t" || t === "-U") {
          idx += 2;
          continue;
        }
        if (t.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) {
          idx++;
          continue;
        }
        break;
      }
      continue;
    }
    if (base === "nice") {
      idx++;
      while (idx < tokens.length) {
        const t = tokens[idx]!;
        if (t === "-n") {
          idx += 2;
          continue;
        }
        if (t.startsWith("-")) {
          idx++;
          continue;
        }
        break;
      }
      continue;
    }
    if (base === "xargs") {
      idx++;
      while (idx < tokens.length) {
        const t = tokens[idx]!;
        if (t === "--") {
          idx++;
          break;
        }
        if (
          t === "-I" ||
          t === "-J" ||
          t === "-n" ||
          t === "-P" ||
          t === "-L" ||
          t === "-d" ||
          t === "-s" ||
          t === "-E" ||
          t === "-e"
        ) {
          idx += 2;
          continue;
        }
        if (t.startsWith("-")) {
          idx++;
          continue;
        }
        break;
      }
      continue;
    }
    break;
  }
  return idx === 0 ? tokens : tokens.slice(idx);
}

function expandKnownPathVars(
  rawPath: string,
  shellVars?: ReadonlyMap<string, string>,
): string | null {
  const trimmed = rawPath.trim();
  if (!trimmed) return null;
  let expanded = trimmed;
  if (expanded === "~" || expanded.startsWith("~/")) {
    expanded = path.join(os.homedir(), expanded.slice(1));
  }
  // `$$` is always the numeric shell PID, so any digit stands in for it during path checks.
  expanded = expanded.replace(/\$\$|\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (full, braced, bare) => {
    if (full === "$$") return "0";
    const name = (braced ?? bare) as string;
    if (shellVars?.has(name)) {
      return shellVars.get(name)!;
    }
    if (name === "TMPDIR") return os.tmpdir();
    if (name === "HOME") return os.homedir();
    return full;
  });
  // Re-check tilde if a variable expanded to `~/...`
  if (expanded === "~" || expanded.startsWith("~/")) {
    expanded = path.join(os.homedir(), expanded.slice(1));
  }
  // Unexpanded shell variables or command substitutions cannot be safely proven confined
  if (/[$`()]/.test(expanded)) {
    return null;
  }
  return expanded;
}

const SHELL_VAR_ASSIGN_RE = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/;
const SHELL_VAR_APPEND_RE = /^[A-Za-z_][A-Za-z0-9_]*\+=/;
const SHELL_VAR_ASSIGN_OR_APPEND_RE = /^([A-Za-z_][A-Za-z0-9_]*)\+?=/;
const SHELL_DECL_VAR_NAME_RE = /^([A-Za-z_][A-Za-z0-9_]*)(?:\+?=|$)/;
const SHELL_PARAM_ASSIGN_RE = /\$\{[A-Za-z_][A-Za-z0-9_]*:?=/;
const MKTEMP_ENV_PARAM_ASSIGN_RE = /\$\{(?:PATH|TMPDIR):?=/;
const SHELL_FUNC_DEF_HEAD_RE = /^[A-Za-z0-9_./:+@-]+\(\)/;
const SHELL_VAR_REF_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g;
const SHELL_REDIR_OP_ONLY_RE =
  /^(?:(?:[0-9]+|\{[A-Za-z_][A-Za-z0-9_]*\})?(?:>>|>\||>&|<&|<>|<<-|<<<|<<|>|<)|&>>?)$/;
const SHELL_REDIR_ATTACHED_RE =
  /^(?:(?:[0-9]+|\{[A-Za-z_][A-Za-z0-9_]*\})?(?:>>|>\||>&|<&|<>|>|<)|&>>?).+$/;
const SHELL_GLUED_REDIR_CMD_RE = /^([A-Za-z_./][A-Za-z0-9_./-]*)[<>]/;
const PURE_MKTEMP_ASSIGN_RE =
  /^(?:export[ \t]+)?([A-Za-z_][A-Za-z0-9_]*)=(?:\$\(([A-Za-z0-9 _./-]+)\)|"\$\(([A-Za-z0-9 _./-]+)\)")$/;
const MKTEMP_SYNTHETIC_DIR = path.join(os.tmpdir(), "__mira_mktemp_dir__");
const MKTEMP_INVALIDATING_CMDS = new Set([
  "read",
  "unset",
  "eval",
  "source",
  ".",
  "set",
  "let",
  "mapfile",
  "readarray",
  "getopts",
  // Non-mktemp declaration/assignment builtins (trusted `export T=$(mktemp ...)` returns
  // early in `parseTrustedMktempAssignment` before reaching this check).
  "export",
  "local",
  "readonly",
  "declare",
  "typeset",
]);
const MKTEMP_SHADOW_CMDS = new Set([
  "alias",
  "trap",
  "enable",
  "hash",
  "eval",
  "source",
  ".",
]);
const MKTEMP_ENV_SENSITIVE_VARS = new Set(["PATH", "TMPDIR"]);
const SHELL_DECL_CMDS = new Set([
  "export",
  "local",
  "readonly",
  "declare",
  "typeset",
]);
const MKTEMP_GLUED_REDIR_CMDS = new Set([
  ...SHELL_DECL_CMDS,
  ...MKTEMP_INVALIDATING_CMDS,
  ...MKTEMP_SHADOW_CMDS,
  "command",
  "builtin",
  "exec",
  "env",
  "nohup",
  "time",
]);
const SHELL_PREFIX_PERSIST_CMDS = new Set([
  ":",
  "export",
  "readonly",
  "declare",
  "typeset",
  "local",
  "eval",
  "source",
  ".",
  "set",
  "unset",
  "trap",
  "exec",
  "builtin",
]);
const SHELL_CONTROL_FLOW_KEYWORDS = new Set([
  "if",
  "then",
  "elif",
  "else",
  "fi",
  "for",
  "while",
  "until",
  "case",
  "do",
  "done",
  "{",
  "}",
]);
const SHELL_LEADING_CTRL_PREFIXES = new Set([
  "if",
  "then",
  "elif",
  "else",
  "do",
  "while",
  "until",
  "{",
  "!",
  "time",
]);

function stripShellRedirectionTokens(
  segment: string,
  tokens: readonly string[],
  rawTokens: readonly string[],
): { readonly tokens: readonly string[]; readonly rawTokens: readonly string[] } {
  const rawAligned = rawTokens.length === tokens.length;
  if (!segment.includes(">") && !segment.includes("<")) {
    return {
      tokens,
      rawTokens: rawAligned ? rawTokens : tokens,
    };
  }
  const outTokens: string[] = [];
  const outRawTokens: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const raw = rawAligned ? rawTokens[i]! : tokens[i]!;
    const ch0 = raw.charCodeAt(0);
    const maybeRedir =
      ch0 === 62 /* > */ ||
      ch0 === 60 /* < */ ||
      ch0 === 38 /* & */ ||
      ch0 === 123 /* { */ ||
      (ch0 >= 48 && ch0 <= 57 /* 0-9 */);
    if (maybeRedir && (raw.includes(">") || raw.includes("<"))) {
      if (SHELL_REDIR_OP_ONLY_RE.test(raw)) {
        i++;
        continue;
      }
      if (SHELL_REDIR_ATTACHED_RE.test(raw)) {
        continue;
      }
    }
    outTokens.push(tokens[i]!);
    if (rawAligned) {
      outRawTokens.push(rawTokens[i]!);
    }
  }
  return {
    tokens: outTokens,
    rawTokens: rawAligned ? outRawTokens : outTokens,
  };
}

function unwrapCommandAndBuiltin(tokens: readonly string[]): readonly string[] {
  let cur = stripLeadingEnvAndWrappers(tokens);
  while (cur.length > 0) {
    const base = path.basename(cur[0]!).toLowerCase();
    if (base === "builtin") {
      let bIdx = 1;
      while (bIdx < cur.length && cur[bIdx] === "--") bIdx++;
      cur = stripLeadingEnvAndWrappers(cur.slice(bIdx));
      continue;
    }
    break;
  }
  return cur;
}

function stripShellBuiltinPrefixesForDecl(tokens: readonly string[]): readonly string[] {
  let idx = 0;
  while (idx < tokens.length) {
    const tok = tokens[idx]!;
    if (SHELL_VAR_ASSIGN_RE.test(tok)) {
      idx++;
      continue;
    }
    const base = path.basename(tok).toLowerCase();
    if (base === "builtin") {
      idx++;
      while (idx < tokens.length && tokens[idx] === "--") idx++;
      continue;
    }
    if (base === "command") {
      let next = idx + 1;
      let queryOnly = false;
      while (next < tokens.length && tokens[next]!.startsWith("-")) {
        const flag = tokens[next]!;
        if (flag === "--") {
          next++;
          break;
        }
        if (/[vV]/.test(flag.slice(1))) {
          queryOnly = true;
          break;
        }
        next++;
      }
      if (queryOnly) break;
      idx = next;
      continue;
    }
    break;
  }
  return idx === 0 ? tokens : tokens.slice(idx);
}

interface MktempTrustState {
  readonly vars: Set<string>;
  disabled: boolean;
}

function createMktempTrustState(): MktempTrustState {
  return { vars: new Set<string>(), disabled: false };
}

function isPathEqualOrInsideTempRoot(candidateDir: string): boolean {
  // On Windows `/tmp` would resolve to an ordinary directory on the current drive.
  const tempRoots = [path.resolve(os.tmpdir()), ...(process.platform === "win32" ? [] : ["/tmp"])];
  const lexicalTarget = path.resolve(candidateDir);
  const realTarget = resolveRealPathOrAncestor(lexicalTarget);
  return tempRoots.some((root) => {
    const lexicalRoot = path.resolve(root);
    const lexicalRel = path.relative(lexicalRoot, lexicalTarget);
    if (lexicalRel.startsWith("..") || path.isAbsolute(lexicalRel)) {
      return false;
    }
    const realRoot = resolveRealPathOrAncestor(lexicalRoot);
    const realRel = path.relative(realRoot, realTarget);
    if (realRel.startsWith("..") || path.isAbsolute(realRel)) {
      return false;
    }
    return true;
  });
}

/**
 * Matches a pure assignment `NAME=$(mktemp ...)` or `NAME="$(mktemp ...)"` (optionally
 * prefixed with `export `) whose command substitution executes only `mktemp` inside
 * system temp roots (`os.tmpdir()` or `/tmp`).
 */
function parseTrustedMktempAssignment(segment: string): string | null {
  const folded = foldShellLineContinuations(segment).trim();
  const m = PURE_MKTEMP_ASSIGN_RE.exec(folded);
  if (!m) return null;
  const varName = m[1]!;
  const inner = (m[2] ?? m[3])!;
  const parts = inner.trim().split(/ +/).filter(Boolean);
  if (parts.length === 0 || parts[0] !== "mktemp") {
    return null;
  }

  let template: string | null = null;
  for (let i = 1; i < parts.length; i++) {
    const arg = parts[i]!;
    if (arg.startsWith("-")) {
      // Allow only `-d` / `-q` (and combined forms like `-dq`), before any template.
      if (template !== null || !/^-[dq]+$/.test(arg)) {
        return null;
      }
      continue;
    }
    if (template !== null) {
      return null;
    }
    template = arg;
  }

  if (template !== null) {
    if (!template.startsWith("/") || template.endsWith("/")) {
      return null;
    }
    const segs = template.split("/");
    if (segs.includes("..") || segs.includes(".")) {
      return null;
    }
    const parentDir = path.dirname(template);
    if (!isPathEqualOrInsideTempRoot(parentDir)) {
      return null;
    }
  }

  return varName;
}

function clearMktempVars(
  vars: Map<string, string>,
  mktempState?: MktempTrustState,
): void {
  if (!mktempState || mktempState.vars.size === 0) return;
  for (const name of mktempState.vars) {
    vars.delete(name);
  }
  mktempState.vars.clear();
}

function disableMktempTrust(
  vars: Map<string, string>,
  mktempState?: MktempTrustState,
): void {
  if (!mktempState) return;
  clearMktempVars(vars, mktempState);
  mktempState.disabled = true;
}

function hasGluedRedirSensitiveCmd(
  segment: string,
  cmdRawTokens: readonly string[],
): boolean {
  if (!segment.includes(">") && !segment.includes("<")) return false;
  let idx = 0;
  while (idx < cmdRawTokens.length) {
    const raw = cmdRawTokens[idx]!;
    if (SHELL_VAR_ASSIGN_OR_APPEND_RE.test(raw)) {
      idx++;
      continue;
    }
    const glued = SHELL_GLUED_REDIR_CMD_RE.exec(raw);
    if (glued) {
      const cmdBase = path.basename(glued[1]!).toLowerCase();
      return (
        MKTEMP_GLUED_REDIR_CMDS.has(cmdBase) ||
        (cmdBase === "printf" && segment.includes("-v"))
      );
    }
    const base = path.basename(raw).toLowerCase();
    if (
      base === "rtk" ||
      base === "command" ||
      base === "builtin" ||
      base === "nohup" ||
      base === "exec"
    ) {
      idx++;
      while (idx < cmdRawTokens.length && cmdRawTokens[idx]!.startsWith("-")) {
        if (cmdRawTokens[idx] === "--") {
          idx++;
          break;
        }
        idx++;
      }
      continue;
    }
    if (base === "env") {
      idx++;
      while (idx < cmdRawTokens.length) {
        const t = cmdRawTokens[idx]!;
        if (t === "--") {
          idx++;
          break;
        }
        if (t === "-u" || t === "-C" || t === "-S") {
          idx += 2;
          continue;
        }
        if (t.startsWith("-") || SHELL_VAR_ASSIGN_OR_APPEND_RE.test(t)) {
          idx++;
          continue;
        }
        break;
      }
      continue;
    }
    if (base === "time") {
      idx++;
      while (idx < cmdRawTokens.length) {
        const t = cmdRawTokens[idx]!;
        if (t === "--") {
          idx++;
          break;
        }
        if (t === "-f" || t === "-o") {
          idx += 2;
          continue;
        }
        if (t.startsWith("-")) {
          idx++;
          continue;
        }
        break;
      }
      continue;
    }
    break;
  }
  return false;
}

/**
 * Returns true when a shell segment can shadow `mktemp`, install shell hooks, enter a
 * brace group, or mutate `PATH`/`TMPDIR`, so all existing and subsequent `mktemp`
 * assignments in the same command must stop being trusted.
 */
function segmentDisablesMktempTrust(
  segment: string,
  tokens: readonly string[],
  rawTokens: readonly string[],
): boolean {
  if (MKTEMP_ENV_PARAM_ASSIGN_RE.test(segment)) {
    return true;
  }

  const rawAligned = rawTokens.length === tokens.length;
  const braceSource = rawAligned ? rawTokens : tokens;
  if (
    (segment.includes("{") || segment.includes("}")) &&
    braceSource.some((t) => t === "{" || t === "}")
  ) {
    return true;
  }

  // Strip redirection tokens (including leading `>/dev/null`, `2>/dev/null`, `2>&1`,
  // and split `> /dev/null`) before inspecting control-flow prefixes, env assignments,
  // and effective commands.
  const redirStripped = stripShellRedirectionTokens(segment, tokens, rawTokens);
  const normTokens = redirStripped.tokens;
  const normRawTokens = redirStripped.rawTokens;

  // Strip leading control-flow prefixes so constructs like `then PATH=/x`,
  // `while PATH=/x`, `until PATH=/x`, `then alias mktemp=...`, or `then function mktemp ...`
  // are still inspected.
  let start = 0;
  while (start < normTokens.length) {
    const tok = normTokens[start]!;
    const raw = normRawTokens[start]!;
    if (SHELL_LEADING_CTRL_PREFIXES.has(tok) && raw === tok) {
      start++;
      continue;
    }
    break;
  }

  const cmdTokens = start === 0 ? normTokens : normTokens.slice(start);
  const cmdRawTokens = start === 0 ? normRawTokens : normRawTokens.slice(start);
  if (cmdTokens.length === 0) return false;

  // Fail closed when a declaration/invalidating/shadowing command word is glued to an
  // unquoted redirection operator (e.g. `export>/dev/null T=/Users/x`), which the
  // tokenizer keeps as a single token instead of splitting on `<`/`>`.
  if (hasGluedRedirSensitiveCmd(segment, cmdRawTokens)) {
    return true;
  }

  // Function definitions: `function name ...`, `name() ...`, `name () ...`, `name(){...`
  if (
    (cmdTokens[0] === "function" && cmdRawTokens[0] === "function") ||
    SHELL_FUNC_DEF_HEAD_RE.test(cmdRawTokens[0]!) ||
    (cmdRawTokens.length >= 2 && /^\(\)/.test(cmdRawTokens[1]!))
  ) {
    return true;
  }

  // Loop variable binding overwriting PATH/TMPDIR (e.g. `for PATH in /x`)
  if (
    (cmdTokens[0] === "for" || cmdTokens[0] === "select") &&
    cmdRawTokens[0] === cmdTokens[0] &&
    cmdTokens[1] &&
    MKTEMP_ENV_SENSITIVE_VARS.has(cmdTokens[1])
  ) {
    return true;
  }

  // Leading assignments (`PATH=...`, `TMPDIR=...`, `PATH+=...`, zsh `path=(...)`)
  let assignIdx = 0;
  let touchesSensitiveEnv = false;
  while (assignIdx < cmdTokens.length) {
    const tok = cmdTokens[assignIdx]!;
    const m = SHELL_VAR_ASSIGN_OR_APPEND_RE.exec(tok);
    if (!m) break;
    const name = m[1]!;
    if (
      MKTEMP_ENV_SENSITIVE_VARS.has(name) ||
      (name === "path" && /^path\+?=\(/.test(tok))
    ) {
      touchesSensitiveEnv = true;
    }
    assignIdx++;
  }
  if (touchesSensitiveEnv) {
    if (assignIdx >= cmdTokens.length) {
      return true;
    }
    const followingCmd = path.basename(cmdTokens[assignIdx]!).toLowerCase();
    if (SHELL_PREFIX_PERSIST_CMDS.has(followingCmd)) {
      return true;
    }
  }

  const unwrapped = unwrapCommandAndBuiltin(cmdTokens);
  if (unwrapped.length === 0) return false;
  const effectiveCmd = path.basename(unwrapped[0]!).toLowerCase();

  if (MKTEMP_SHADOW_CMDS.has(effectiveCmd)) {
    return true;
  }

  if (SHELL_DECL_CMDS.has(effectiveCmd)) {
    // Readonly declarations can make a later `T=$(mktemp -d)` fail at runtime while
    // retaining a previously assigned dangerous value, so disable mktemp trust permanently.
    if (effectiveCmd === "readonly") {
      return true;
    }
    let argIdx = 1;
    let afterDoubleDash = false;
    while (argIdx < unwrapped.length) {
      const arg = unwrapped[argIdx]!;
      if (!afterDoubleDash && arg === "--") {
        afterDoubleDash = true;
        argIdx++;
        continue;
      }
      if (!afterDoubleDash && arg.startsWith("-")) {
        // Nameref (`declare -n` / `typeset -n` / `local -n`) can alias PATH/TMPDIR/T;
        // readonly flags (`declare -r` / `typeset -rx` / `local -r` / `export -r`) can
        // prevent later `T=$(mktemp -d)` reassignment.
        if (
          (/^-[a-zA-Z]*n/.test(arg) && effectiveCmd !== "export") ||
          /^-[a-zA-Z]*r/.test(arg)
        ) {
          return true;
        }
        argIdx++;
        continue;
      }
      const m = SHELL_DECL_VAR_NAME_RE.exec(arg);
      if (
        m &&
        (MKTEMP_ENV_SENSITIVE_VARS.has(m[1]!) ||
          (m[1] === "path" && /^path\+?=\(/.test(arg)))
      ) {
        return true;
      }
      argIdx++;
    }
  }

  if (
    effectiveCmd === "unset" ||
    effectiveCmd === "read" ||
    effectiveCmd === "mapfile" ||
    effectiveCmd === "readarray" ||
    effectiveCmd === "getopts"
  ) {
    for (let i = 1; i < unwrapped.length; i++) {
      if (MKTEMP_ENV_SENSITIVE_VARS.has(unwrapped[i]!)) {
        return true;
      }
    }
  }

  if (effectiveCmd === "printf" && segment.includes("-v")) {
    for (let i = 1; i < unwrapped.length; i++) {
      const arg = unwrapped[i]!;
      if (arg === "-v") {
        const next = unwrapped[i + 1];
        if (next && MKTEMP_ENV_SENSITIVE_VARS.has(next)) {
          return true;
        }
      } else if (
        arg.startsWith("-v") &&
        MKTEMP_ENV_SENSITIVE_VARS.has(arg.slice(2))
      ) {
        return true;
      }
    }
  }

  return false;
}

function targetReferencesMktempVar(
  target: string,
  mktempVars?: ReadonlySet<string>,
): boolean {
  if (!mktempVars || mktempVars.size === 0) return false;
  SHELL_VAR_REF_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = SHELL_VAR_REF_RE.exec(target)) !== null) {
    const name = (m[1] ?? m[2])!;
    if (mktempVars.has(name)) {
      return true;
    }
  }
  return false;
}

function isSafeQuotedMktempTarget(
  unquotedTarget: string,
  rawToken: string | null,
  mktempVars: ReadonlySet<string>,
): boolean {
  if (!rawToken) return false;
  if (
    rawToken.length < 3 ||
    !rawToken.startsWith('"') ||
    !rawToken.endsWith('"') ||
    rawToken.slice(1, -1).includes('"')
  ) {
    return false;
  }
  const inner = rawToken.slice(1, -1);
  const match =
    /^\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))(\/.*)?$/.exec(
      inner,
    );
  if (!match) {
    return false;
  }
  const varName = (match[1] ?? match[2])!;
  if (!mktempVars.has(varName)) {
    return false;
  }
  const subPath = match[3];
  if (subPath !== undefined) {
    const parts = subPath.slice(1).split("/");
    if (parts.length === 0) return false;
    for (const seg of parts) {
      if (!seg || seg === "." || seg === ".." || !/^[A-Za-z0-9._-]+$/.test(seg)) {
        return false;
      }
    }
  }
  if (unquotedTarget.split("/").includes("..")) {
    return false;
  }
  return true;
}

function hasUnquotedSubshellParen(segment: string): boolean {
  let quote: "'" | '"' | null = null;
  let escaped = false;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "(") return true;
  }
  return false;
}

/**
 * Extracts static pure variable assignments (`W=/path`, `export W="/path"`, `local W=...`)
 * and trusted `mktemp` assignments (`T=$(mktemp -d ...)`) into `vars` / `mktempState` so
 * subsequent delete targets like `rm -rf "$W/tmp"` or `rm -rf "$T"` can be resolved safely
 * within the same shell command.
 *
 * Security invariants:
 * - Prefix env assignments (`HOME=/tmp/x rm -rf $HOME`) NEVER participate in expansion for
 *   the same segment (in POSIX shell, `$HOME` expands BEFORE the prefix env var applies).
 * - Control flow (`if`/`then`/`for`/`while`/`{`/`}`/...), subshells `(`, `+=` appends, and
 *   `cd`/`pushd` invalidate all previously recorded variables.
 * - Function definitions, brace groups, shadowing/hook builtins (`alias`, `trap`, `enable`,
 *   `hash`, `eval`, `source`, `.`), and `PATH`/`TMPDIR` mutations clear all tracked `mktemp`
 *   variables and permanently disable `mktemp` trust for the remainder of the command.
 * - Shell builtins that can mutate variables indirectly (`read`, `unset`, `eval`, `source`, `.`,
 *   `set`, `let`, `mapfile`, `readarray`, `getopts`, `printf -v`, `${VAR:=...}`) invalidate all
 *   tracked `mktemp` variables.
 */
function recordShellVarAssignments(
  segment: string,
  vars: Map<string, string>,
  mktempState?: MktempTrustState,
): ReadonlyMap<string, string> {
  const mktempVarName = parseTrustedMktempAssignment(segment);
  if (mktempVarName !== null) {
    if (MKTEMP_ENV_SENSITIVE_VARS.has(mktempVarName)) {
      disableMktempTrust(vars, mktempState);
      vars.delete(mktempVarName);
      return vars;
    }
    if (mktempState?.disabled) {
      vars.delete(mktempVarName);
      return vars;
    }
    vars.set(mktempVarName, MKTEMP_SYNTHETIC_DIR);
    mktempState?.vars.add(mktempVarName);
    return vars;
  }

  const tokens = tokenizeShellSegment(segment);
  if (tokens.length === 0) return vars;
  const rawTokens = tokenizeShellSegmentRaw(segment);

  if (mktempState && segmentDisablesMktempTrust(segment, tokens, rawTokens)) {
    disableMktempTrust(vars, mktempState);
  }

  // Strip redirection tokens before inspecting commands and declarations.
  const { tokens: cleanTokens } = stripShellRedirectionTokens(segment, tokens, rawTokens);

  // Invalidate recorded vars on control flow, brace groups, subshells, `+=`, or directory changes
  const unwrapped = unwrapCommandAndBuiltin(cleanTokens);
  const effectiveCmd = unwrapped[0] ? path.basename(unwrapped[0]).toLowerCase() : "";
  const hasPlusEq = segment.includes("+=");
  if (
    hasUnquotedSubshellParen(segment) ||
    effectiveCmd === "cd" ||
    effectiveCmd === "pushd" ||
    effectiveCmd === "popd" ||
    cleanTokens.some(
      (t) =>
        SHELL_CONTROL_FLOW_KEYWORDS.has(t) ||
        (hasPlusEq && t.includes("+=") && SHELL_VAR_APPEND_RE.test(t)),
    )
  ) {
    vars.clear();
    mktempState?.vars.clear();
    return vars;
  }

  if (mktempState && mktempState.vars.size > 0) {
    let invalidatesMktemp =
      MKTEMP_INVALIDATING_CMDS.has(effectiveCmd) ||
      SHELL_PARAM_ASSIGN_RE.test(segment);
    if (!invalidatesMktemp && effectiveCmd === "printf" && segment.includes("-v")) {
      for (let i = 1; i < unwrapped.length; i++) {
        const arg = unwrapped[i]!;
        if (arg === "-v" || arg.startsWith("-v")) {
          invalidatesMktemp = true;
          break;
        }
      }
    }
    if (invalidatesMktemp) {
      clearMktempVars(vars, mktempState);
    }
  }

  const declTokens = stripShellBuiltinPrefixesForDecl(cleanTokens);
  let assignSource = cleanTokens;
  let idx = 0;
  let isDeclStmt = false;
  if (declTokens.length > 0 && SHELL_DECL_CMDS.has(declTokens[0]!)) {
    isDeclStmt = true;
    assignSource = declTokens;
    idx = 1;
    while (idx < assignSource.length && assignSource[idx]!.startsWith("-")) {
      const flag = assignSource[idx]!;
      if (flag === "--") {
        idx++;
        break;
      }
      if (/^-[a-zA-Z]*n/.test(flag)) {
        clearMktempVars(vars, mktempState);
      }
      idx++;
    }
  }

  // Ordinary assignments must not expand through synthetic mktemp paths (prevents
  // `U="$T/../etc"; rm -rf "$U"` from bypassing mktemp quote/path validation).
  let staticVars: ReadonlyMap<string, string> = vars;
  if (mktempState && mktempState.vars.size > 0) {
    const filtered = new Map<string, string>();
    for (const [k, v] of vars) {
      if (!mktempState.vars.has(k)) {
        filtered.set(k, v);
      }
    }
    staticVars = filtered;
  }

  const inlineAssignments: Array<[string, string | null]> = [];
  if (isDeclStmt) {
    for (; idx < assignSource.length; idx++) {
      const m = SHELL_VAR_ASSIGN_RE.exec(assignSource[idx]!);
      if (!m) continue;
      const name = m[1]!;
      const rawVal = m[2]!;
      const resolvedVal = rawVal === "" ? "" : expandKnownPathVars(rawVal, staticVars);
      inlineAssignments.push([name, resolvedVal]);
    }
  } else {
    while (idx < assignSource.length) {
      const m = SHELL_VAR_ASSIGN_RE.exec(assignSource[idx]!);
      if (!m) break;
      const name = m[1]!;
      const rawVal = m[2]!;
      const resolvedVal = rawVal === "" ? "" : expandKnownPathVars(rawVal, staticVars);
      inlineAssignments.push([name, resolvedVal]);
      idx++;
    }
  }

  if (inlineAssignments.length === 0) return vars;

  // Pure assignment statement (`W=/foo` or `export W=/foo`): persists for later segments
  if (isDeclStmt || idx >= assignSource.length) {
    for (const [name, val] of inlineAssignments) {
      mktempState?.vars.delete(name);
      if (val !== null) {
        vars.set(name, val);
      } else {
        vars.delete(name);
      }
    }
    return vars;
  }

  // Inline prefix env assignment (`HOME=/tmp/x rm -rf $HOME`): do NOT apply to this segment's expansion
  return vars;
}

function buildAllowedDeleteRoots(ctx?: DangerousCommandContext): string[] {
  const roots = new Set<string>();
  if (ctx?.cwd) {
    roots.add(path.resolve(ctx.cwd));
  }
  if (ctx?.allowedWriteRoots) {
    for (const r of ctx.allowedWriteRoots) {
      if (r && r.trim()) {
        roots.add(path.resolve(r));
      }
    }
  }
  roots.add(path.resolve(os.tmpdir()));
  if (process.platform !== "win32") roots.add("/tmp");
  return [...roots];
}

function extractDeleteTargetsFromSegment(segment: string): {
  readonly isDeleteCmd: boolean;
  readonly targets: readonly string[] | null;
  readonly rawTargets: readonly (string | null)[] | null;
} {
  const allTokens = tokenizeShellSegment(segment);
  const allRawTokens = tokenizeShellSegmentRaw(segment);
  const rawAligned = allRawTokens.length === allTokens.length;
  const tokens = stripLeadingEnvAndWrappers(allTokens);
  if (tokens.length === 0) {
    return { isDeleteCmd: false, targets: null, rawTargets: null };
  }
  const rawOffset = allTokens.length - tokens.length;
  const rawAt = (idx: number): string | null =>
    rawAligned ? (allRawTokens[rawOffset + idx] ?? null) : null;
  const cmd = path.basename(tokens[0]!).toLowerCase();
  if (cmd === "rm" || cmd === "rmdir" || cmd === "unlink" || cmd === "shred") {
    const targets: string[] = [];
    const rawTargets: (string | null)[] = [];
    let afterDoubleDash = false;
    for (let i = 1; i < tokens.length; i++) {
      const tok = tokens[i]!;
      if (!afterDoubleDash && tok === "--") {
        afterDoubleDash = true;
        continue;
      }
      if (!afterDoubleDash && tok.startsWith("-")) {
        continue;
      }
      targets.push(tok);
      rawTargets.push(rawAt(i));
    }
    return {
      isDeleteCmd: true,
      targets: targets.length > 0 ? targets : null,
      rawTargets: targets.length > 0 ? rawTargets : null,
    };
  }

  if (cmd === "find" && tokens.some((t) => t === "-delete")) {
    const targets: string[] = [];
    const rawTargets: (string | null)[] = [];
    for (let i = 1; i < tokens.length; i++) {
      const tok = tokens[i]!;
      if (tok.startsWith("-") || tok === "(" || tok === "!") {
        break;
      }
      targets.push(tok);
      rawTargets.push(rawAt(i));
    }
    return {
      isDeleteCmd: true,
      targets: targets.length > 0 ? targets : ["."],
      rawTargets: targets.length > 0 ? rawTargets : ["."],
    };
  }

  return { isDeleteCmd: false, targets: null, rawTargets: null };
}

const GIT_DIR_MARKER_TARGET_RE =
  /^\$\(git rev-parse (?:--git-dir|--absolute-git-dir)\)\/([A-Z0-9]+(?:_[A-Z0-9]+)+)$/;
/** Upper-case names Git itself keeps in the git dir (`MERGE_HEAD`, `COMMIT_EDITMSG`, `BISECT_LOG`, ...). */
const GIT_INTERNAL_MARKER_RE = /HEAD|MERGE|REBASE|BISECT|MSG/;

/**
 * Tool-owned marker file directly inside the current git dir, e.g.
 * `"$(git rev-parse --git-dir)/CURRENT_ISSUE"`. Requiring an underscore keeps `config`,
 * `index`, `refs` etc. out even on case-insensitive file systems.
 */
function isGitDirMarkerTarget(target: string): boolean {
  const name = GIT_DIR_MARKER_TARGET_RE.exec(target)?.[1];
  return name !== undefined && !GIT_INTERNAL_MARKER_RE.test(name);
}

function areDeleteTargetsConfined(
  targets: readonly string[] | null,
  ctx?: DangerousCommandContext,
  shellVars?: ReadonlyMap<string, string>,
  rawTargets?: readonly (string | null)[] | null,
  mktempVars?: ReadonlySet<string>,
): boolean {
  if (!targets || targets.length === 0) {
    return false;
  }
  const allowedRoots = buildAllowedDeleteRoots(ctx);
  const baseCwd = ctx?.cwd ? path.resolve(ctx.cwd) : undefined;

  for (let i = 0; i < targets.length; i++) {
    const raw = targets[i]!;
    const trimmed = raw.trim();
    if (
      !trimmed ||
      trimmed === "/" ||
      trimmed === "/*" ||
      trimmed === "~" ||
      trimmed === "~/" ||
      trimmed === "~/*" ||
      trimmed === "*" ||
      trimmed === "." ||
      trimmed === ".."
    ) {
      return false;
    }
    if (isGitDirMarkerTarget(trimmed)) continue;
    if (mktempVars && targetReferencesMktempVar(trimmed, mktempVars)) {
      const rawToken = rawTargets ? (rawTargets[i] ?? null) : null;
      if (!isSafeQuotedMktempTarget(trimmed, rawToken, mktempVars)) {
        return false;
      }
    }
    const expanded = expandKnownPathVars(trimmed, shellVars);
    if (!expanded) {
      return false;
    }
    // Strip trailing glob wildcard component (e.g. /tmp/demo/* -> /tmp/demo)
    // only when checking containment of a directory's contents; if the parent
    // itself is a root like `/tmp/*`, check `/tmp/__glob__` inside `/tmp`.
    const normalizedForCheck = expanded.endsWith("/*")
      ? path.join(expanded.slice(0, -2) || "/", "__glob__")
      : expanded;

    let resolved: string;
    if (path.isAbsolute(normalizedForCheck)) {
      resolved = path.resolve(normalizedForCheck);
    } else {
      if (!baseCwd) {
        return false;
      }
      resolved = path.resolve(baseCwd, normalizedForCheck);
    }

    if (
      !allowedRoots.some((root) =>
        isPathStrictlyInsideDeleteRoot(root, resolved),
      )
    ) {
      return false;
    }
  }
  return true;
}

const RM_RECURSIVE_FLAG_RE = /(?:^|\s)(?:-[a-zA-Z]*[rR][a-zA-Z]*|--recursive)(?=\s|$)/;
const RM_FORCE_FLAG_RE = /(?:^|\s)(?:-[a-zA-Z]*f[a-zA-Z]*|--force)(?=\s|$)/;
// Optional git global flags before subcommand: -C <dir>, -c <k=v>, --git-dir=<d>, --work-tree=<d>, --no-pager, etc.
const GIT_GLOBAL_OPTS = String.raw`(?:\s+(?:-[Cc]\s+\S+|--(?:git-dir|work-tree)(?:=|\s+)\S+|--no-pager|-p))*`;
const GIT_RESET_HARD_RE = new RegExp(`\\bgit${GIT_GLOBAL_OPTS}\\s+reset\\b[^\\n]*\\s--hard\\b`, "i");
const GIT_CLEAN_FORCE_RE = new RegExp(`\\bgit${GIT_GLOBAL_OPTS}\\s+clean\\b[^\\n]*\\s(?:-[a-zA-Z]*f[a-zA-Z]*|--force)(?=\\s|$)`, "i");
const GIT_PUSH_FORCE_RE = new RegExp(
  `\\bgit${GIT_GLOBAL_OPTS}\\s+push\\b[^\\n]*\\s(?:--force(?!-with-lease)(?=\\s|$)|-f(?=\\s|$)|\\+[^\\s]+)`,
  "i",
);
const OTHER_DANGEROUS_RE =
  /\b(?:drop\s+table|truncate\s+table|sudo|mkfs(?:\.[a-z0-9]+)?|chmod\s+777)\b|\bdd\b[^;&|]*\bof=\/dev\/(?:disk|sd|nvme|hd)/i;

// --- Hard-Gate Matchers ---

const PROTECTED_BRANCH_NAMES = String.raw`(?:main|master|dev|develop|prod|production|release\/[^\s]+)`;
const GIT_PUSH_CMD_RE = new RegExp(`\\bgit${GIT_GLOBAL_OPTS}\\s+push\\b`, "i");
const GIT_PUSH_ANY_FORCE_RE = /(?:^|\s)(?:--force(?:-with-lease)?|-f)(?=\s|$)/i;
const GIT_PUSH_DELETE_FLAG_RE = /(?:^|\s)(?:--delete|-d)(?=\s|$)/i;
const GIT_PUSH_COLON_DELETE_RE = /(?:^|\s):[^\s:]+(?=\s|$)/;
const GIT_PUSH_PLUS_PROTECTED_RE = new RegExp(
  `(?:^|\\s)\\+(?:[^\\s:]*:)?(?:refs\\/heads\\/)?${PROTECTED_BRANCH_NAMES}(?=\\s|$)`,
  "i",
);
const GIT_PROTECTED_BRANCH_TOKEN_RE = new RegExp(
  `^(?:refs\\/heads\\/)?${PROTECTED_BRANCH_NAMES}$`,
  "i",
);
const GIT_PROTECTED_REWRITE_RE = new RegExp(
  `\\bgit${GIT_GLOBAL_OPTS}\\s+(?:filter-branch|filter-repo)\\b|\\bgit${GIT_GLOBAL_OPTS}\\s+branch\\b[^\\n]*\\s-D\\s+${PROTECTED_BRANCH_NAMES}(?=\\s|$)|\\bgit${GIT_GLOBAL_OPTS}\\s+update-ref\\b[^\\n]*\\s-d\\s+refs\\/heads\\/${PROTECTED_BRANCH_NAMES}(?=\\s|$)`,
  "i",
);

const DEFAULT_BRANCH_CACHE_TTL_MS = 30_000;
const defaultBranchCache = new Map<
  string,
  { readonly at: number; readonly branch: string | undefined }
>();

/**
 * Cheaply resolves the repository's default branch name from `refs/remotes/origin/HEAD`.
 * Cached per directory with a short TTL and only invoked when a session has candidate
 * own branches and the command is a remote delete. Returns `undefined` if unavailable
 * (static protected branch rules still apply).
 */
function resolveRepoDefaultBranch(dir: string): string | undefined {
  const resolved = path.resolve(dir);
  const now = Date.now();
  const cached = defaultBranchCache.get(resolved);
  if (cached && now - cached.at < DEFAULT_BRANCH_CACHE_TTL_MS) {
    return cached.branch;
  }
  let branch: string | undefined;
  try {
    const stdout = execFileSync(
      "git",
      [
        "-C",
        resolved,
        "symbolic-ref",
        "--quiet",
        "--short",
        "refs/remotes/origin/HEAD",
      ],
      {
        encoding: "utf8",
        timeout: 1_000,
        stdio: ["ignore", "pipe", "ignore"],
      },
    ).trim();
    if (stdout) {
      if (stdout.startsWith("refs/remotes/origin/")) {
        branch = stdout.slice("refs/remotes/origin/".length);
      } else if (stdout.startsWith("origin/")) {
        branch = stdout.slice("origin/".length);
      } else {
        branch = stdout;
      }
    }
  } catch {
    branch = undefined;
  }
  if (defaultBranchCache.size >= 256) {
    const oldest = defaultBranchCache.keys().next().value;
    if (oldest !== undefined) defaultBranchCache.delete(oldest);
  }
  defaultBranchCache.set(resolved, { at: now, branch });
  return branch;
}

function safeRealpathOrResolve(p: string): string {
  const resolved = path.resolve(p);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

/**
 * Resolves the canonical main Git repository root for `start` (handling linked
 * worktrees via `.git` file `gitdir:` + `commondir`), or `undefined` if `start`
 * is not inside a Git repository. Kept local to avoid a circular dependency with
 * `mira-config.ts`.
 */
function resolveGitMainRepoRoot(start: string): string | undefined {
  let cursor = path.resolve(start);
  while (true) {
    const dotGit = path.join(cursor, ".git");
    try {
      const stat = fs.statSync(dotGit);
      if (stat.isDirectory()) {
        return safeRealpathOrResolve(cursor);
      }
      if (stat.isFile()) {
        const raw = fs.readFileSync(dotGit, "utf8");
        const match = /^gitdir:\s*(.+)$/m.exec(raw);
        if (match?.[1]) {
          const gitDir = path.resolve(cursor, match[1].trim());
          const commonDirFile = path.join(gitDir, "commondir");
          let commonGitDir = gitDir;
          if (fs.existsSync(commonDirFile)) {
            const relCommon = fs.readFileSync(commonDirFile, "utf8").trim();
            if (relCommon) {
              commonGitDir = path.resolve(gitDir, relCommon);
            }
          } else if (path.basename(path.dirname(gitDir)) === "worktrees") {
            commonGitDir = path.dirname(path.dirname(gitDir));
          }
          if (path.basename(commonGitDir) === ".git") {
            return safeRealpathOrResolve(path.dirname(commonGitDir));
          }
        }
        return safeRealpathOrResolve(cursor);
      }
    } catch {
      // Not a git root at this level
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      return undefined;
    }
    cursor = parent;
  }
}

/**
 * Verifies that `targetDir` is either the session's `cwd` itself, or lies inside
 * `cwd` / `allowedWriteRoots` AND resolves to the exact same Git main repository
 * root as `sessionCwd`. Prevents `-C` / `cd` from targeting another repository
 * (including a sibling repo or submodule under an allowed parent directory).
 */
function isSameGitRepoDir(
  targetDir: string,
  sessionCwd: string,
  allowedWriteRoots: readonly string[],
): boolean {
  const resolvedTarget = safeRealpathOrResolve(targetDir);
  const resolvedSession = safeRealpathOrResolve(sessionCwd);
  if (resolvedTarget === resolvedSession) {
    return true;
  }
  const candidates = [sessionCwd, ...allowedWriteRoots];
  const insideAllowed = candidates.some((root) => {
    if (!root) return false;
    const resolvedRoot = safeRealpathOrResolve(root);
    return (
      resolvedTarget === resolvedRoot ||
      resolvedTarget.startsWith(resolvedRoot + path.sep)
    );
  });
  if (!insideAllowed) {
    return false;
  }
  const targetRoot = resolveGitMainRepoRoot(resolvedTarget);
  const sessionRoot = resolveGitMainRepoRoot(resolvedSession);
  return targetRoot !== undefined && targetRoot === sessionRoot;
}

/**
 * Returns `true` if a raw shell token contains unquoted/double-quoted variable
 * expansions, command substitutions, globs, redirections, or unbalanced quotes.
 */
function hasUnsafeShellExpansion(rawToken: string): boolean {
  let quote: "'" | '"' | null = null;
  let ansiSingleQuote = false;
  for (let i = 0; i < rawToken.length; i++) {
    const ch = rawToken[i]!;
    if (quote === "'") {
      if (ansiSingleQuote && ch === "\\" && i + 1 < rawToken.length) {
        i++;
        continue;
      }
      if (ch === "'") {
        quote = null;
        ansiSingleQuote = false;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === "\\" && i + 1 < rawToken.length) {
        i++;
        continue;
      }
      if (ch === '"') {
        quote = null;
        continue;
      }
      if (ch === "$" || ch === "`") {
        return true;
      }
      continue;
    }
    if (ch === "\\") {
      if (i + 1 >= rawToken.length) return true;
      i++;
      continue;
    }
    if (ch === "$" && rawToken[i + 1] === "'") {
      quote = "'";
      ansiSingleQuote = true;
      i++;
      continue;
    }
    if (ch === "$" && rawToken[i + 1] === '"') {
      return true;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (
      ch === "$" ||
      ch === "`" ||
      ch === "*" ||
      ch === "?" ||
      ch === "[" ||
      ch === "]" ||
      ch === "{" ||
      ch === "}" ||
      ch === "~" ||
      ch === "!" ||
      ch === "<" ||
      ch === ">"
    ) {
      return true;
    }
  }
  return quote !== null;
}

const HARMLESS_PUSH_REDIR_RE = /^(?:\d*&?>\/dev\/null|\d*>&\d+)$/;
const UNSAFE_GIT_CONFIG_KEY_RE =
  /^(?:remote\.|url\.|core\.worktree|core\.gitdir|core\.bare|include\.|includeif\.)/i;
const SAFE_GIT_GLOBAL_NOARG_FLAGS = new Set([
  "--no-pager",
  "-p",
  "--paginate",
  "--no-replace-objects",
  "--no-optional-locks",
  "--literal-pathspecs",
  "--noglob-pathspecs",
]);
const SAFE_GIT_PUSH_NOARG_FLAGS = new Set([
  "--quiet",
  "--verbose",
  "--progress",
  "--no-progress",
  "--porcelain",
  "--no-verify",
  "--verify",
  "--dry-run",
  "--atomic",
  "--no-atomic",
  "--ipv4",
  "--ipv6",
]);

interface BranchDeleteContext {
  readonly cwd: string;
  readonly allowedWriteRoots: readonly string[];
  readonly sessionBranches?: readonly string[];
  readonly currentDir?: string;
  readonly cwdUntrusted?: boolean;
}

/**
 * Updates tracked working directory across shell segments (`cd` / `pushd` / `popd`)
 * so that `cd <session worktree or main repo> && git push origin --delete <own>`
 * is recognized safely while any `cd` to another repo, variable, or `cd -` fails closed.
 */
function updateSegmentDirTracking(
  seg: string,
  sessionCwd: string,
  allowedWriteRoots: readonly string[],
  state: { currentDir: string; cwdUntrusted: boolean },
): void {
  const tokens = tokenizeShellSegment(seg);
  const rawTokens = tokenizeShellSegmentRaw(seg);
  if (tokens.length === 0) return;
  let idx = 0;
  while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx]!)) {
    idx++;
  }
  if (idx >= tokens.length) return;
  const cmd = tokens[idx]!.replace(/^[({]+/, "");
  if (cmd === "popd") {
    state.cwdUntrusted = true;
    return;
  }
  if (cmd !== "cd" && cmd !== "pushd") {
    return;
  }
  idx++;
  let afterDoubleDash = false;
  const args: { readonly val: string; readonly raw: string }[] = [];
  for (; idx < tokens.length; idx++) {
    const tok = tokens[idx]!;
    const raw = rawTokens[idx] ?? tok;
    if (HARMLESS_PUSH_REDIR_RE.test(raw)) {
      continue;
    }
    if (!afterDoubleDash && tok === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && (tok === "-L" || tok === "-P")) {
      continue;
    }
    args.push({ val: tok, raw });
  }
  if (args.length > 1) {
    state.cwdUntrusted = true;
    return;
  }
  if (args.length === 0) {
    state.currentDir = os.homedir();
    state.cwdUntrusted = !isSameGitRepoDir(
      state.currentDir,
      sessionCwd,
      allowedWriteRoots,
    );
    return;
  }
  const arg = args[0]!;
  if (arg.val === "-") {
    state.cwdUntrusted = true;
    return;
  }
  let expandedVal = arg.val;
  let rawToCheck = arg.raw;
  if (arg.raw === "~" || arg.raw.startsWith("~/")) {
    expandedVal =
      arg.val === "~"
        ? os.homedir()
        : path.join(os.homedir(), arg.val.slice(2));
    rawToCheck = arg.raw.slice(1);
  }
  if (hasUnsafeShellExpansion(rawToCheck)) {
    state.cwdUntrusted = true;
    return;
  }
  if (!path.isAbsolute(expandedVal) && state.cwdUntrusted) {
    return;
  }
  state.currentDir = path.isAbsolute(expandedVal)
    ? path.resolve(expandedVal)
    : path.resolve(state.currentDir, expandedVal);
  state.cwdUntrusted = !isSameGitRepoDir(
    state.currentDir,
    sessionCwd,
    allowedWriteRoots,
  );
}

/**
 * Returns `true` ONLY when `tokens`/`rawTokens` unambiguously represent a
 * non-forced remote branch delete on `origin` where EVERY deleted ref is an exact
 * (case-sensitive) match in `ctx.sessionBranches`, is non-protected (both static
 * list and resolved repo default branch), and targets the session's own Git repo.
 * Fails closed (`false`) on any ambiguity, force flag, mixed refspec, unknown flag,
 * expansion/glob, or foreign repo directory.
 */
function isExemptOwnBranchRemoteDelete(
  tokens: readonly string[],
  rawTokens: readonly string[],
  ctx: BranchDeleteContext,
): boolean {
  if (
    !ctx.sessionBranches ||
    ctx.sessionBranches.length === 0 ||
    tokens.length === 0 ||
    tokens.length !== rawTokens.length
  ) {
    return false;
  }

  for (let i = 0; i < rawTokens.length; i++) {
    const raw = rawTokens[i]!;
    if (HARMLESS_PUSH_REDIR_RE.test(raw)) continue;
    if (hasUnsafeShellExpansion(raw)) {
      return false;
    }
  }

  // Strip harmless leading env assignments and wrappers; fail closed on GIT_* env overrides.
  let idx = 0;
  while (idx < tokens.length) {
    const tok = tokens[idx]!;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
      if (/^GIT_/i.test(tok)) {
        return false;
      }
      idx++;
      continue;
    }
    const base = path.basename(tok).toLowerCase();
    if (base === "command" || base === "rtk") {
      idx++;
      if (idx < tokens.length && tokens[idx] === "--") {
        idx++;
      }
      continue;
    }
    if (base === "env") {
      idx++;
      while (idx < tokens.length) {
        const t = tokens[idx]!;
        if (t === "--") {
          idx++;
          break;
        }
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) {
          if (/^GIT_/i.test(t)) {
            return false;
          }
          idx++;
          continue;
        }
        // Reject env flags like -C, -S, -i, -u that could alter dir or environment unexpectedly
        if (t.startsWith("-")) {
          return false;
        }
        break;
      }
      continue;
    }
    break;
  }

  if (idx >= tokens.length || path.basename(tokens[idx]!).toLowerCase() !== "git") {
    return false;
  }
  idx++;

  // Parse git global options before `push`.
  let repoDir = ctx.currentDir ?? path.resolve(ctx.cwd);
  let dirTrusted = !ctx.cwdUntrusted;
  let foundPush = false;
  while (idx < tokens.length) {
    const tok = tokens[idx]!;
    if (tok === "push") {
      foundPush = true;
      idx++;
      break;
    }
    if (SAFE_GIT_GLOBAL_NOARG_FLAGS.has(tok)) {
      idx++;
      continue;
    }
    if (tok === "-c") {
      const kv = tokens[idx + 1];
      if (!kv || UNSAFE_GIT_CONFIG_KEY_RE.test(kv)) {
        return false;
      }
      idx += 2;
      continue;
    }
    if (tok.startsWith("-c") && tok.length > 2) {
      if (UNSAFE_GIT_CONFIG_KEY_RE.test(tok.slice(2))) {
        return false;
      }
      idx++;
      continue;
    }
    if (tok === "-C" || (tok.startsWith("-C") && tok.length > 2)) {
      const dirArg = tok === "-C" ? tokens[idx + 1] : tok.slice(2);
      if (!dirArg) {
        return false;
      }
      if (path.isAbsolute(dirArg)) {
        repoDir = path.resolve(dirArg);
        dirTrusted = isSameGitRepoDir(repoDir, ctx.cwd, ctx.allowedWriteRoots);
      } else {
        if (!dirTrusted) {
          return false;
        }
        repoDir = path.resolve(repoDir, dirArg);
        dirTrusted = isSameGitRepoDir(repoDir, ctx.cwd, ctx.allowedWriteRoots);
      }
      idx += tok === "-C" ? 2 : 1;
      continue;
    }
    // Fail closed on --git-dir, --work-tree, or any unrecognized global flag.
    return false;
  }

  if (!foundPush || !dirTrusted) {
    return false;
  }
  if (!isSameGitRepoDir(repoDir, ctx.cwd, ctx.allowedWriteRoots)) {
    return false;
  }

  // Parse `git push` options and positional arguments.
  let hasDeleteFlag = false;
  let afterDoubleDash = false;
  const positional: string[] = [];
  for (; idx < tokens.length; idx++) {
    const tok = tokens[idx]!;
    const raw = rawTokens[idx]!;
    if (HARMLESS_PUSH_REDIR_RE.test(raw)) {
      continue;
    }
    if (!afterDoubleDash && tok === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && tok.startsWith("-")) {
      if (tok === "--delete") {
        hasDeleteFlag = true;
        continue;
      }
      if (SAFE_GIT_PUSH_NOARG_FLAGS.has(tok)) {
        continue;
      }
      if (tok === "-o" || tok === "--push-option") {
        if (idx + 1 >= tokens.length) {
          return false;
        }
        idx++;
        continue;
      }
      if (tok.startsWith("--push-option=")) {
        continue;
      }
      // Safe short-flag combinations only; rejects -f, -fd, -df, etc.
      if (/^-[dqvn46]+$/.test(tok)) {
        if (tok.includes("d")) {
          hasDeleteFlag = true;
        }
        continue;
      }
      // Fail closed on any force flag (--force, --force-with-lease[=...],
      // --force-if-includes, -f, -fd) or unrecognized option (--prune, --mirror, etc.).
      return false;
    }
    positional.push(tok);
  }

  // Must have `<remote>` + at least one `<ref>`.
  if (positional.length < 2) {
    return false;
  }
  // Remote must be literally `origin` (never a URL or another remote).
  if (positional[0] !== "origin") {
    return false;
  }

  const ownBranches = new Set(ctx.sessionBranches);
  const defaultBranch = resolveRepoDefaultBranch(repoDir);
  const defaultBranchLower = defaultBranch?.toLowerCase();

  for (const ref of positional.slice(1)) {
    let rawTarget: string;
    if (hasDeleteFlag) {
      if (!ref || ref.startsWith("+") || ref.includes(":")) {
        return false;
      }
      rawTarget = ref;
    } else {
      // Colon-delete syntax: every refspec in the push must be `:branch` (no mixed refspecs).
      if (!ref.startsWith(":")) {
        return false;
      }
      rawTarget = ref.slice(1);
      if (!rawTarget || rawTarget.startsWith("+") || rawTarget.includes(":")) {
        return false;
      }
    }
    const branch = rawTarget.startsWith("refs/heads/")
      ? rawTarget.slice("refs/heads/".length)
      : rawTarget;
    if (!branch) {
      return false;
    }
    // Exact case-sensitive match against trusted Core session branches.
    if (!ownBranches.has(branch)) {
      return false;
    }
    // Static protected branch list (case-insensitive).
    if (GIT_PROTECTED_BRANCH_TOKEN_RE.test(branch)) {
      return false;
    }
    // Repository default branch (case-insensitive defense-in-depth).
    if (defaultBranchLower && branch.toLowerCase() === defaultBranchLower) {
      return false;
    }
  }

  return true;
}

function isGitPushSegmentTokens(tokens: readonly string[]): boolean {
  const stripped = stripLeadingEnvAndWrappers(tokens);
  if (stripped.length < 2) return false;
  if (path.basename(stripped[0]!).toLowerCase() !== "git") return false;
  for (let i = 1; i < stripped.length; i++) {
    const tok = stripped[i]!;
    if (tok === "push") return true;
    if (
      tok === "-C" ||
      tok === "-c" ||
      tok === "--git-dir" ||
      tok === "--work-tree" ||
      tok === "--namespace" ||
      tok === "--super-prefix" ||
      tok === "--config-env"
    ) {
      i++;
      continue;
    }
    if (tok.startsWith("-")) continue;
    return false;
  }
  return false;
}

/**
 * Returns `true` when `tokens`/`rawTokens` contain an outer-level `git ... push`
 * invocation (a bare `git` token followed by `push` after global flags, or a
 * `git push` inside a command substitution such as `$(git push ...)` /
 * `` `git push ...` ``), rather than `git push` appearing solely inside a quoted
 * embedded script argument (e.g. `sh -c 'git push origin --delete own'`).
 */
function hasOuterLevelGitPush(
  tokens: readonly string[],
  rawTokens: readonly string[],
): boolean {
  for (let i = 0; i < tokens.length; i++) {
    const tokI = tokens[i]!;
    const raw = rawTokens[i] ?? tokI;
    if (
      (raw.includes("$(") || raw.includes("`")) &&
      !raw.startsWith("'") &&
      GIT_PUSH_CMD_RE.test(tokI)
    ) {
      return true;
    }
    const strippedLead = tokI.replace(/^(?:\$\(|[({!`])+/, "");
    const base = path.basename(strippedLead).toLowerCase();
    if (base !== "git") continue;
    for (let j = i + 1; j < tokens.length; j++) {
      const tok = tokens[j]!;
      if (tok === "push") return true;
      if (
        tok === "-C" ||
        tok === "-c" ||
        tok === "--git-dir" ||
        tok === "--work-tree" ||
        tok === "--namespace" ||
        tok === "--super-prefix" ||
        tok === "--config-env"
      ) {
        j++;
        continue;
      }
      if (tok.startsWith("-")) continue;
      break;
    }
  }
  return false;
}

function isProtectedBranchOrRemoteDelete(
  seg: string,
  branchCtx?: BranchDeleteContext,
): boolean {
  if (GIT_PROTECTED_REWRITE_RE.test(seg)) {
    return true;
  }
  const tokens = tokenizeShellSegment(seg);
  const rawTokens = tokenizeShellSegmentRaw(seg);
  const directGitPush = isGitPushSegmentTokens(tokens);
  if (!directGitPush) {
    if (!GIT_PUSH_CMD_RE.test(seg)) {
      return false;
    }
    // Defer to `extractEmbeddedCommands` ONLY when `git push` appears solely inside
    // a quoted/embedded argument (no outer-level `git ... push` token or command
    // substitution). Any outer-level push (even with unrecognized prefixes like
    // `if`, `!`, `xargs`, `timeout`, `nice`, or subshell `(`) must be evaluated here.
    if (
      !hasOuterLevelGitPush(tokens, rawTokens) &&
      extractEmbeddedCommands(seg).length > 0
    ) {
      return false;
    }
  }
  const pushIdx = tokens.findIndex((t) => t.toLowerCase() === "push");
  const positional: string[] = [];
  let hasDeleteToken = false;
  let hasForceToken = false;
  let afterDoubleDash = false;
  if (pushIdx >= 0) {
    for (let i = pushIdx + 1; i < tokens.length; i++) {
      const tok = tokens[i]!;
      if (!afterDoubleDash && tok === "--") {
        afterDoubleDash = true;
        continue;
      }
      if (!afterDoubleDash && tok.startsWith("-")) {
        if (tok === "--delete" || /^-[a-zA-Z]*d[a-zA-Z]*$/.test(tok)) {
          hasDeleteToken = true;
        }
        if (
          tok === "--force" ||
          tok === "--force-with-lease" ||
          tok.startsWith("--force-with-lease=") ||
          tok === "--force-if-includes" ||
          /^-[a-zA-Z]*f[a-zA-Z]*$/.test(tok)
        ) {
          hasForceToken = true;
        }
        if (/^(?:-o|--push-option|--repo|--receive-pack|--exec)$/.test(tok)) {
          i++;
        }
        continue;
      }
      positional.push(tok);
    }
  }

  const hasColonDeleteToken = positional.some(
    (ref) => ref.startsWith(":") || ref.startsWith("+:"),
  );

  // Remote branch delete: `git push origin --delete foo`, `git push -d origin foo`,
  // `git push origin :foo`, or quoted `git push origin ":main"`.
  if (
    GIT_PUSH_DELETE_FLAG_RE.test(seg) ||
    GIT_PUSH_COLON_DELETE_RE.test(seg) ||
    hasDeleteToken ||
    hasColonDeleteToken
  ) {
    if (branchCtx && isExemptOwnBranchRemoteDelete(tokens, rawTokens, branchCtx)) {
      return false;
    }
    return true;
  }

  // Explicit `+main` / `+HEAD:main` refspec (unquoted or quoted).
  if (GIT_PUSH_PLUS_PROTECTED_RE.test(seg)) {
    return true;
  }
  for (const ref of positional.slice(1)) {
    if (ref.startsWith("+")) {
      const cleaned = ref.slice(1).replace(/[)`]+$/, "");
      const dest = cleaned.includes(":") ? cleaned.split(":").pop() ?? "" : cleaned;
      if (GIT_PROTECTED_BRANCH_TOKEN_RE.test(dest)) {
        return true;
      }
    }
  }

  if (GIT_PUSH_ANY_FORCE_RE.test(seg) || hasForceToken) {
    // `git push --force` with no explicit branch could target current default/protected branch
    if (positional.length <= 1) {
      return true;
    }
    // Check branch/refspec arguments (positional[1..])
    for (const ref of positional.slice(1)) {
      const cleaned = ref.replace(/^\+/, "").replace(/[)`]+$/, "");
      const dest = cleaned.includes(":") ? cleaned.split(":").pop() ?? "" : cleaned;
      if (GIT_PROTECTED_BRANCH_TOKEN_RE.test(dest)) {
        return true;
      }
    }
  }
  return false;
}

const PUBLISH_RELEASE_DEPLOY_CMD_RE =
  /\b(?:(?:npm|pnpm|yarn|bun|cargo|poetry)\s+publish|twine\s+upload|gem\s+push|docker\s+push|helm\s+(?:push|install|upgrade|uninstall|rollback)|gh\s+release(?!\s+(?:list|view)\b)|(?:vercel|netlify|fly|flyctl|wrangler|firebase|serverless|sls|heroku|railway|render|amplify|cdk|pulumi|terraform)\s+(?:deploy|apply|destroy|publish|release)|vercel\s+--prod|kubectl\s+(?:apply|delete|rollout|patch|replace)|(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:deploy|release|publish)(?:\s|$|:prod|:production))\b/i;

const NON_DEPLOY_INSPECT_CMDS = new Set([
  "cat",
  "head",
  "tail",
  "less",
  "more",
  "bat",
  "echo",
  "printf",
  "ls",
  "find",
  "stat",
  "wc",
  "rg",
  "grep",
  "egrep",
  "fgrep",
  "sed",
  "awk",
  "diff",
  "git",
  "chmod",
  "chown",
  "touch",
  "mkdir",
  "cp",
  "mv",
  "ln",
  "rm",
  "rmdir",
  "readlink",
  "realpath",
  "dirname",
  "basename",
  "file",
  "which",
  "type",
]);

const SCRIPT_INTERPRETERS = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "ksh",
  "node",
  "bun",
  "deno",
  "tsx",
  "ts-node",
  "python",
  "python3",
  "ruby",
  "perl",
]);

const REAL_DEPLOY_SCRIPT_BASENAME_RE =
  /^(?:(?:prod|production|staging|stage|release)[-_])?deploy(?:[-_][a-z0-9_-]+)?\.(?:sh|ts|js|mjs|py|ps1|bat|cmd)$/i;

const NON_DEPLOY_SUBCOMMANDS = new Set([
  "--help",
  "-h",
  "--dry-run",
  "dry-run",
  "status",
  "check",
  "verify",
  "list",
  "ls",
  "show",
  "info",
  "mark",
  "plan",
  "diff",
]);

function quoteShellArg(arg: string): string {
  if (!arg || /[\s"'\\;|&<>()]/.test(arg)) {
    return `'${arg.replace(/'/g, "'\\''")}'`;
  }
  return arg;
}

interface EmbeddedCommand {
  readonly text: string;
  readonly forcedRemoteDb?: boolean;
  readonly usesPositionalArgs?: boolean;
  readonly failClosed?: boolean;
}

const SHELL_REDIRECTION_TOKEN_RE = /^(?:\d*)(?:<<<|<<-?|>>?|<)/;

const SSH_OPTIONS_WITH_ARG: Readonly<Record<string, true>> = {
  "-b": true, "-c": true, "-D": true, "-E": true, "-e": true, "-F": true,
  "-I": true, "-i": true, "-J": true, "-L": true, "-l": true, "-m": true,
  "-O": true, "-o": true, "-p": true, "-Q": true, "-R": true, "-S": true,
  "-W": true, "-w": true,
};

const DOCKER_GLOBAL_VALUE_OPTIONS: Readonly<Record<string, true>> = {
  "-H": true, "--host": true, "-c": true, "--context": true, "--config": true,
  "-l": true, "--log-level": true, "--tlscacert": true, "--tlscert": true,
  "--tlskey": true,
};

const DOCKER_GLOBAL_BOOL_OPTIONS: Readonly<Record<string, true>> = {
  "-D": true, "--debug": true, "--tls": true, "--tlsverify": true,
  "-v": true, "--version": true, "-h": true, "--help": true,
};

const DOCKER_COMPOSE_GLOBAL_VALUE_OPTIONS: Readonly<Record<string, true>> = {
  "-f": true, "--file": true, "-p": true, "--project-name": true,
  "--project-directory": true, "--env-file": true, "--profile": true,
  "--ansi": true, "--progress": true, "--parallel": true, "--log-level": true,
  "-H": true, "--host": true, "--context": true,
};

const DOCKER_COMPOSE_GLOBAL_BOOL_OPTIONS: Readonly<Record<string, true>> = {
  "--verbose": true, "--compatibility": true, "--dry-run": true,
  "--version": true, "-h": true, "--help": true,
};

const DOCKER_EXEC_VALUE_OPTIONS: Readonly<Record<string, true>> = {
  "-e": true, "--env": true, "--env-file": true, "-w": true, "--workdir": true,
  "-u": true, "--user": true, "--detach-keys": true, "--label": true,
  "--platform": true, "--index": true,
};

const DOCKER_EXEC_BOOL_OPTIONS: Readonly<Record<string, true>> = {
  "-d": true, "--detach": true, "-i": true, "--interactive": true,
  "-t": true, "--tty": true, "--privileged": true, "--rm": true,
  "--init": true, "--sig-proxy": true, "--no-TTY": true,
};

const KUBECTL_GLOBAL_VALUE_OPTIONS: Readonly<Record<string, true>> = {
  "-n": true, "--namespace": true, "--context": true, "-s": true,
  "--server": true, "--token": true, "--user": true, "--cluster": true,
  "--kubeconfig": true, "--request-timeout": true, "--as": true,
  "--as-group": true, "--certificate-authority": true,
  "--client-certificate": true, "--client-key": true, "--username": true,
  "--password": true, "--cache-dir": true, "--tls-server-name": true,
  "-v": true, "--v": true,
};

const KUBECTL_GLOBAL_BOOL_OPTIONS: Readonly<Record<string, true>> = {
  "--insecure-skip-tls-verify": true, "--warnings-as-errors": true,
  "--disable-compression": true, "--match-server-version": true,
  "-h": true, "--help": true,
};

const KUBECTL_EXEC_VALUE_OPTIONS: Readonly<Record<string, true>> = {
  ...KUBECTL_GLOBAL_VALUE_OPTIONS,
  "-c": true, "--container": true, "-f": true, "--filename": true,
  "--pod": true, "--retries": true, "--pod-running-timeout": true,
};

const KUBECTL_EXEC_BOOL_OPTIONS: Readonly<Record<string, true>> = {
  ...KUBECTL_GLOBAL_BOOL_OPTIONS,
  "-i": true, "--stdin": true, "-t": true, "--tty": true,
  "-q": true, "--quiet": true,
};

const SHELL_INTERPRETERS: Readonly<Record<string, true>> = {
  sh: true, bash: true, zsh: true, dash: true, ksh: true,
};
const NODE_LIKE_INTERPRETERS: Readonly<Record<string, true>> = {
  node: true, bun: true, deno: true, tsx: true, "ts-node": true,
};

function joinEmbeddedCommandTokens(tokens: readonly string[]): string {
  if (tokens.length === 1) return tokens[0]!;
  return tokens.map(quoteShellArg).join(" ");
}

function extractSshHost(destination: string): string | null {
  if (/^ssh:\/\//i.test(destination)) {
    try {
      return new URL(destination).hostname || null;
    } catch {
      return null;
    }
  }
  let rest = destination;
  const atIdx = rest.lastIndexOf("@");
  if (atIdx !== -1) rest = rest.slice(atIdx + 1);
  if (rest.startsWith("[")) {
    const closeIdx = rest.indexOf("]");
    if (closeIdx !== -1) return rest.slice(1, closeIdx) || null;
  }
  const colonIdx = rest.indexOf(":");
  if (colonIdx !== -1) rest = rest.slice(0, colonIdx);
  return rest || null;
}

function parseSshEmbeddedCommand(tokens: readonly string[]): EmbeddedCommand | null {
  let i = 1;
  let destination: string | undefined;
  let hasUnsafeOption = false;
  let sawDoubleDash = false;
  while (i < tokens.length) {
    const tok = tokens[i]!;
    if (tok === "--") {
      sawDoubleDash = true;
      destination = tokens[i + 1];
      i += 2;
      break;
    }
    if (tok.startsWith("-") && tok !== "-") {
      const harmless =
        tok === "-t" ||
        tok === "-T" ||
        tok === "-q" ||
        tok === "-4" ||
        tok === "-6" ||
        (tok === "-l" && i + 1 < tokens.length) ||
        (tok.startsWith("-l") && tok.length > 2);
      if (!harmless) hasUnsafeOption = true;
      if (tok === "-l") {
        i += 2;
      } else if (!tok.includes("=") && SSH_OPTIONS_WITH_ARG[tok] === true) {
        i += 2;
      } else {
        i += 1;
      }
      continue;
    }
    destination = tok;
    i += 1;
    break;
  }
  if (!destination) return null;
  let remoteEnd = tokens.length;
  for (let j = i; j < tokens.length; j++) {
    if (SHELL_REDIRECTION_TOKEN_RE.test(tokens[j]!)) {
      remoteEnd = j;
      break;
    }
  }
  let remoteStart = i;
  while (remoteStart < remoteEnd && tokens[remoteStart] === "--") {
    sawDoubleDash = true;
    remoteStart += 1;
  }
  const remoteTokens = tokens.slice(remoteStart, remoteEnd);
  if (remoteTokens.length === 0) return null;
  const host = extractSshHost(destination);
  return {
    text: joinEmbeddedCommandTokens(remoteTokens),
    forcedRemoteDb:
      host === null ||
      !isLocalDbHost(host) ||
      hasUnsafeOption ||
      sawDoubleDash,
  };
}

function segmentConsumesShellStdin(segText: string): "shell" | "ssh" | null {
  const tokens = stripLeadingEnvAndWrappers(tokenizeShellSegment(segText));
  if (tokens.length === 0) return null;
  const cmd = path.basename(tokens[0]!).toLowerCase();
  if (SHELL_INTERPRETERS[cmd] === true) {
    let hasInline = false;
    for (let i = 1; i < tokens.length; i++) {
      const tok = tokens[i]!;
      if (SHELL_REDIRECTION_TOKEN_RE.test(tok)) break;
      if (tok === "--") break;
      if (tok === "-o" || tok === "+o" || tok === "--rcfile" || tok === "--init-file") {
        i += 1;
        continue;
      }
      if (!tok.startsWith("-")) break;
      const shortCluster = !tok.startsWith("--") && /^-[A-Za-z]+$/.test(tok);
      if (
        tok === "-c" ||
        tok === "--command" ||
        (shortCluster && tok.slice(1).includes("c"))
      ) {
        hasInline = true;
        break;
      }
    }
    return hasInline ? null : "shell";
  }
  if (cmd === "ssh") {
    const parsed = parseSshEmbeddedCommand(tokens);
    if (!parsed) return "ssh";
    const remoteTokens = tokenizeShellSegment(parsed.text);
    const remoteCmd = remoteTokens[0]
      ? path.basename(remoteTokens[0]).toLowerCase()
      : "";
    return SHELL_INTERPRETERS[remoteCmd] === true ? "ssh" : null;
  }
  return null;
}

function scriptReferencesPositionalArgs(script: string, cmd: string): boolean {
  if (SHELL_INTERPRETERS[cmd] === true) {
    return /\$(?:[0-9@*]|\{[0-9@*][^}]*\})/.test(script);
  }
  if (cmd === "python" || cmd === "python3") {
    return /\bsys\.argv\b/.test(script);
  }
  if (NODE_LIKE_INTERPRETERS[cmd] === true) {
    return /\bprocess\.argv\b/.test(script);
  }
  return /\b(?:sys\.argv|process\.argv)\b/.test(script);
}

function tokensBeforeRedirection(
  tokens: readonly string[],
  start: number,
): string[] {
  const out: string[] = [];
  for (let i = start; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (SHELL_REDIRECTION_TOKEN_RE.test(tok)) break;
    out.push(tok);
  }
  return out;
}

function extractShellStdinArgs(tokens: readonly string[]): string[] {
  let i = 1;
  while (i < tokens.length) {
    const tok = tokens[i]!;
    if (SHELL_REDIRECTION_TOKEN_RE.test(tok)) return [];
    if (tok === "--") {
      i += 1;
      break;
    }
    if (tok === "-o" || tok === "+o" || tok === "--rcfile" || tok === "--init-file") {
      i += 2;
      continue;
    }
    if (tok.startsWith("-")) {
      i += 1;
      continue;
    }
    break;
  }
  return tokensBeforeRedirection(tokens, i);
}

function dockerHostIsRemote(host: string | null | undefined): boolean {
  if (host === null || host === undefined) return false;
  const trimmed = host.trim();
  if (!trimmed) return true;
  if (/^(?:unix:\/\/|\/)/i.test(trimmed)) return false;
  const match = /^(?:tcp|ssh|http|https):\/\/(?:[^@/]+@)?(\[[^\]]+\]|[^:/]+)/i.exec(trimmed);
  const hostname = match?.[1] ?? trimmed;
  return !isLocalDbHost(hostname);
}

function extractDockerHostFromEnv(seg: string): string | null {
  const match = /\bDOCKER_HOST=([^\s;|&]+)/.exec(seg);
  if (!match) return null;
  return (match[1] ?? "").replace(/^['"]|['"]$/g, "");
}

function extractDockerContextFromEnv(seg: string): string | null {
  const match = /\bDOCKER_CONTEXT=([^\s;|&]+)/.exec(seg);
  if (!match) return null;
  return (match[1] ?? "").replace(/^['"]|['"]$/g, "");
}

function dockerContextIsRemote(context: string | null | undefined): boolean {
  if (context === null || context === undefined) return false;
  const trimmed = context.trim();
  if (!trimmed) return true;
  return !/^(?:unix:\/\/|\/)/i.test(trimmed);
}

function parseDockerEmbeddedCommand(
  tokens: readonly string[],
  seg: string,
): EmbeddedCommand | null {
  const base = path.basename(tokens[0]!).toLowerCase();
  let i = 1;
  let dockerHost: string | null = null;
  let dockerContext: string | null = null;
  let failClosed = false;
  const readContextValue = (tok: string): boolean => {
    if (tok === "--context" || tok === "-c") {
      dockerContext = tokens[i + 1] ?? "";
      i += 2;
      return true;
    }
    if (tok.startsWith("--context=")) {
      dockerContext = tok.slice("--context=".length);
      i += 1;
      return true;
    }
    if (tok.startsWith("-c") && tok.length > 2 && !tok.startsWith("--")) {
      dockerContext = tok.slice(2);
      i += 1;
      return true;
    }
    return false;
  };
  if (base === "docker") {
    while (i < tokens.length) {
      const tok = tokens[i]!;
      if (tok === "--") {
        i += 1;
        break;
      }
      if (!tok.startsWith("-")) break;
      if (tok === "-H" || tok === "--host") {
        dockerHost = tokens[i + 1] ?? "";
        i += 2;
        continue;
      }
      if (tok.startsWith("--host=")) {
        dockerHost = tok.slice("--host=".length);
        i += 1;
        continue;
      }
      if (tok.startsWith("-H") && tok.length > 2) {
        dockerHost = tok.slice(2);
        i += 1;
        continue;
      }
      if (readContextValue(tok)) continue;
      if (!tok.includes("=") && DOCKER_GLOBAL_VALUE_OPTIONS[tok] === true) {
        i += 2;
        continue;
      }
      if (tok.startsWith("--")) {
        const key = tok.includes("=") ? tok.slice(0, tok.indexOf("=")) : tok;
        if (DOCKER_GLOBAL_BOOL_OPTIONS[key] !== true && DOCKER_GLOBAL_VALUE_OPTIONS[key] !== true) {
          failClosed = true;
        }
      }
      i += 1;
    }
    const sub = tokens[i]?.toLowerCase();
    if (sub === "compose") {
      i += 1;
      while (i < tokens.length) {
        const tok = tokens[i]!;
        if (tok === "--") {
          i += 1;
          break;
        }
        if (!tok.startsWith("-")) break;
        if (tok === "-H" || tok === "--host") {
          dockerHost = tokens[i + 1] ?? "";
          i += 2;
          continue;
        }
        if (readContextValue(tok)) continue;
        if (!tok.includes("=") && DOCKER_COMPOSE_GLOBAL_VALUE_OPTIONS[tok] === true) {
          i += 2;
          continue;
        }
        if (tok.startsWith("--")) {
          const key = tok.includes("=") ? tok.slice(0, tok.indexOf("=")) : tok;
          if (
            DOCKER_COMPOSE_GLOBAL_BOOL_OPTIONS[key] !== true &&
            DOCKER_COMPOSE_GLOBAL_VALUE_OPTIONS[key] !== true
          ) {
            failClosed = true;
          }
        }
        i += 1;
      }
      if (tokens[i]?.toLowerCase() !== "exec") {
        return failClosed
          ? { text: "", forcedRemoteDb: true, failClosed: true }
          : null;
      }
      i += 1;
    } else if (sub === "exec") {
      i += 1;
    } else {
      return failClosed
        ? { text: "", forcedRemoteDb: true, failClosed: true }
        : null;
    }
  } else if (base === "docker-compose") {
    while (i < tokens.length) {
      const tok = tokens[i]!;
      if (!tok.startsWith("-")) break;
      if (tok === "-H" || tok === "--host") {
        dockerHost = tokens[i + 1] ?? "";
        i += 2;
        continue;
      }
      if (readContextValue(tok)) continue;
      if (!tok.includes("=") && DOCKER_COMPOSE_GLOBAL_VALUE_OPTIONS[tok] === true) {
        i += 2;
        continue;
      }
      if (tok.startsWith("--")) {
        const key = tok.includes("=") ? tok.slice(0, tok.indexOf("=")) : tok;
        if (
          DOCKER_COMPOSE_GLOBAL_BOOL_OPTIONS[key] !== true &&
          DOCKER_COMPOSE_GLOBAL_VALUE_OPTIONS[key] !== true
        ) {
          failClosed = true;
        }
      }
      i += 1;
    }
    if (tokens[i]?.toLowerCase() !== "exec") {
      return failClosed
        ? { text: "", forcedRemoteDb: true, failClosed: true }
        : null;
    }
    i += 1;
  } else {
    return null;
  }
  while (i < tokens.length) {
    const tok = tokens[i]!;
    if (tok === "--") {
      i += 1;
      break;
    }
    if (!tok.startsWith("-")) break;
    if (tok.startsWith("--")) {
      const eq = tok.indexOf("=");
      const key = eq === -1 ? tok : tok.slice(0, eq);
      if (DOCKER_EXEC_VALUE_OPTIONS[key] === true) {
        i += eq === -1 ? 2 : 1;
        continue;
      }
      if (DOCKER_EXEC_BOOL_OPTIONS[key] === true) {
        i += 1;
        continue;
      }
      failClosed = true;
      i += 1;
      continue;
    }
    i += !tok.includes("=") && DOCKER_EXEC_VALUE_OPTIONS[tok] === true ? 2 : 1;
  }
  if (i >= tokens.length) {
    return failClosed
      ? { text: "", forcedRemoteDb: true, failClosed: true }
      : null;
  }
  i += 1; // container / compose service
  if (i >= tokens.length) {
    return failClosed
      ? { text: "", forcedRemoteDb: true, failClosed: true }
      : null;
  }
  const context = dockerContext ?? extractDockerContextFromEnv(seg);
  const forcedRemoteDb =
    failClosed ||
    dockerHostIsRemote(dockerHost ?? extractDockerHostFromEnv(seg)) ||
    dockerContextIsRemote(context);
  let commandEnd = tokens.length;
  for (let j = i; j < tokens.length; j++) {
    if (SHELL_REDIRECTION_TOKEN_RE.test(tokens[j]!)) {
      commandEnd = j;
      break;
    }
  }
  return {
    text: joinEmbeddedCommandTokens(tokens.slice(i, commandEnd)),
    forcedRemoteDb,
    failClosed: failClosed || undefined,
  };
}

function parseKubectlEmbeddedCommand(
  tokens: readonly string[],
): EmbeddedCommand | null {
  let i = 1;
  let failClosed = false;
  while (i < tokens.length) {
    const tok = tokens[i]!;
    if (tok === "--") {
      i += 1;
      break;
    }
    if (!tok.startsWith("-")) break;
    if (tok.startsWith("--")) {
      const eq = tok.indexOf("=");
      const key = eq === -1 ? tok : tok.slice(0, eq);
      if (KUBECTL_GLOBAL_VALUE_OPTIONS[key] === true) {
        i += eq === -1 ? 2 : 1;
        continue;
      }
      if (KUBECTL_GLOBAL_BOOL_OPTIONS[key] === true) {
        i += 1;
        continue;
      }
      failClosed = true;
      i += 1;
      continue;
    }
    i += !tok.includes("=") && KUBECTL_GLOBAL_VALUE_OPTIONS[tok] === true ? 2 : 1;
  }
  if (tokens[i]?.toLowerCase() !== "exec") {
    return failClosed
      ? { text: "", forcedRemoteDb: true, failClosed: true }
      : null;
  }
  i += 1;
  const parseExecOptions = (): void => {
    while (i < tokens.length) {
      const tok = tokens[i]!;
      if (tok === "--") {
        i += 1;
        break;
      }
      if (!tok.startsWith("-")) break;
      if (tok.startsWith("--")) {
        const eq = tok.indexOf("=");
        const key = eq === -1 ? tok : tok.slice(0, eq);
        if (KUBECTL_EXEC_VALUE_OPTIONS[key] === true) {
          i += eq === -1 ? 2 : 1;
          continue;
        }
        if (KUBECTL_EXEC_BOOL_OPTIONS[key] === true) {
          i += 1;
          continue;
        }
        failClosed = true;
        i += 1;
        continue;
      }
      i += !tok.includes("=") && KUBECTL_EXEC_VALUE_OPTIONS[tok] === true ? 2 : 1;
    }
  };
  parseExecOptions();
  if (i >= tokens.length) {
    return failClosed
      ? { text: "", forcedRemoteDb: true, failClosed: true }
      : null;
  }
  i += 1; // pod
  parseExecOptions();
  if (i >= tokens.length) {
    return failClosed
      ? { text: "", forcedRemoteDb: true, failClosed: true }
      : null;
  }
  let commandEnd = tokens.length;
  for (let j = i; j < tokens.length; j++) {
    if (SHELL_REDIRECTION_TOKEN_RE.test(tokens[j]!)) {
      commandEnd = j;
      break;
    }
  }
  return {
    text: joinEmbeddedCommandTokens(tokens.slice(i, commandEnd)),
    forcedRemoteDb: true,
    failClosed: failClosed || undefined,
  };
}

/**
 * Extracts embedded shell commands executed by `sh -c "..."` / `bash -c "..."` /
 * `find ... -exec <cmd> ... \;` / `eval` / `ssh` / `docker exec` / `kubectl exec`
 * so they are recursively scanned by the full hard-gate engine.
 */
function extractEmbeddedCommands(seg: string): EmbeddedCommand[] {
  const tokens = stripLeadingEnvAndWrappers(tokenizeShellSegment(seg));
  if (tokens.length === 0) return [];
  const cmd = path.basename(tokens[0]!).toLowerCase();
  const embedded: EmbeddedCommand[] = [];

  if (SCRIPT_INTERPRETERS.has(cmd)) {
    const isShell = SHELL_INTERPRETERS[cmd] === true;
    const isNodeLike = NODE_LIKE_INTERPRETERS[cmd] === true;
    let foundInline = false;
    for (let i = 1; i < tokens.length; i++) {
      const tok = tokens[i]!;
      if (tok === "-o" || tok === "+o" || tok === "--rcfile" || tok === "--init-file") {
        i += 1;
        continue;
      }
      if (tok.startsWith("--eval=")) {
        const inlineCode = tok.slice("--eval=".length);
        if (inlineCode) {
          const uses = scriptReferencesPositionalArgs(inlineCode, cmd);
          const restArgs = tokensBeforeRedirection(tokens, i + 1);
          embedded.push({
            text:
              uses && restArgs.length > 0
                ? `${inlineCode} ${joinEmbeddedCommandTokens(restArgs)}`
                : inlineCode,
            usesPositionalArgs: uses,
          });
        }
        foundInline = true;
        break;
      }
      const shortCluster = !tok.startsWith("--") && /^-[A-Za-z]+$/.test(tok);
      const isInlineFlag =
        tok === "-c" ||
        tok === "-e" ||
        tok === "--eval" ||
        (isNodeLike && (tok === "-p" || tok === "--print")) ||
        (shortCluster &&
          (isShell
            ? tok.slice(1).includes("c")
            : /[ce]/.test(tok.slice(1)) || (isNodeLike && tok.slice(1).includes("p"))));
      if (isInlineFlag) {
        const inlineCode = tokens[i + 1];
        if (inlineCode) {
          const uses = scriptReferencesPositionalArgs(inlineCode, cmd);
          const restArgs = tokensBeforeRedirection(tokens, i + 2);
          embedded.push({
            text:
              uses && restArgs.length > 0
                ? `${inlineCode} ${joinEmbeddedCommandTokens(restArgs)}`
                : inlineCode,
            usesPositionalArgs: uses,
          });
        }
        foundInline = true;
        break;
      }
      if (!tok.startsWith("-")) break;
    }
    if (!foundInline) {
      const hereIdx = tokens.indexOf("<<<");
      if (hereIdx !== -1 && tokens[hereIdx + 1]) {
        const script = tokens[hereIdx + 1]!;
        const uses = scriptReferencesPositionalArgs(script, cmd);
        const stdinArgs = isShell
          ? extractShellStdinArgs(tokens.slice(0, hereIdx))
          : [];
        embedded.push({
          text:
            uses && stdinArgs.length > 0
              ? `${script} ${joinEmbeddedCommandTokens(stdinArgs)}`
              : script,
          usesPositionalArgs: uses,
        });
      }
    }
  } else if (cmd === "eval") {
    if (tokens.length > 1) {
      embedded.push({ text: joinEmbeddedCommandTokens(tokens.slice(1)) });
    }
  } else if (cmd === "ssh") {
    const sshEmbedded = parseSshEmbeddedCommand(tokens);
    if (sshEmbedded) embedded.push(sshEmbedded);
  } else if (cmd === "docker" || cmd === "docker-compose") {
    const dockerEmbedded = parseDockerEmbeddedCommand(tokens, seg);
    if (dockerEmbedded) embedded.push(dockerEmbedded);
  } else if (cmd === "kubectl") {
    const kubectlEmbedded = parseKubectlEmbeddedCommand(tokens);
    if (kubectlEmbedded) embedded.push(kubectlEmbedded);
  } else if (cmd === "find") {
    for (let i = 1; i < tokens.length; i++) {
      const tok = tokens[i]!;
      if (tok === "-exec" || tok === "-execdir" || tok === "-ok" || tok === "-okdir") {
        const inner: string[] = [];
        let j = i + 1;
        while (j < tokens.length && tokens[j] !== ";" && tokens[j] !== "+") {
          inner.push(tokens[j]!);
          j++;
        }
        if (inner.length > 0) {
          embedded.push({ text: inner.map(quoteShellArg).join(" ") });
        }
        i = j;
      }
    }
  }

  return embedded;
}

function isPublishReleaseDeploySegment(seg: string): boolean {
  const tokens = stripLeadingEnvAndWrappers(tokenizeShellSegment(seg));
  if (tokens.length === 0) return false;
  const cmd = path.basename(tokens[0]!).toLowerCase();

  // Never trigger on text/file/git inspection commands whose arguments merely mention deploy/publish.
  // (`find -exec ...` is handled separately via `extractEmbeddedCommands`.)
  if (NON_DEPLOY_INSPECT_CMDS.has(cmd)) {
    return false;
  }
  // `gh pr ...` / `gh issue ...` comments or bodies are not releases.
  if (cmd === "gh" && tokens[1] && tokens[1].toLowerCase() !== "release") {
    return false;
  }

  if (PUBLISH_RELEASE_DEPLOY_CMD_RE.test(seg)) {
    return true;
  }

  // Direct deploy script execution (`./deploy.sh`, `./deploy-frontend.sh`, `scripts/deploy-prod.sh`)
  let scriptToken: string | undefined;
  let argStartIdx = 1;
  if (SCRIPT_INTERPRETERS.has(cmd)) {
    for (let i = 1; i < tokens.length; i++) {
      const tok = tokens[i]!;
      if (tok === "-c" || tok === "-e" || tok === "--eval") {
        // Inline code string is recursively evaluated by `matchHardGateShellText`
        const inlineCode = tokens[i + 1] ?? "";
        return PUBLISH_RELEASE_DEPLOY_CMD_RE.test(inlineCode);
      }
      if (tok.startsWith("-")) continue;
      scriptToken = tok;
      argStartIdx = i + 1;
      break;
    }
  } else {
    scriptToken = tokens[0]!;
    argStartIdx = 1;
  }

  if (!scriptToken) return false;
  const scriptBase = path.posix.basename(scriptToken.replace(/\\/g, "/"));
  if (!REAL_DEPLOY_SCRIPT_BASENAME_RE.test(scriptBase)) {
    return false;
  }
  // Only exempt when the IMMEDIATELY FOLLOWING argument is a non-deploy helper subcommand
  // (e.g. `deploy-tasks.sh mark 123` or `./deploy.sh --dry-run`), never when `check`/`status`
  // appears later in the argument list (e.g. `./deploy-frontend.sh prod status`).
  const immediateArg = tokens[argStartIdx]?.toLowerCase();
  if (immediateArg && NON_DEPLOY_SUBCOMMANDS.has(immediateArg)) {
    return false;
  }
  return true;
}

const KEYCHAIN_AND_VAULT_CMD_RE =
  /\b(?:security\s+(?:find-generic-password|find-internet-password|dump-keychain|export|find-certificate)|secret-tool\s+lookup|(?:op|bw)\s+(?:read|get|item\s+get)|vault\s+(?:kv\s+get|read)|pass\s+show)\b/i;

const ENV_TEMPLATE_BASENAME_RE = /^\.env\.(?:example|sample|template|dist|defaults?)$/i;

const SECRET_BASENAME_RE =
  /^(?:id_rsa|id_dsa|id_ecdsa|id_ed25519|credentials(?:\.json)?|\.netrc|\.npmrc|\.pypirc|\.dockercfg|secrets?\.(?:ya?ml|json)|master\.key|service[-_]?account.*\.json)$/i;

const SECRET_EXT_RE = /\.(?:pem|key|p12|pfx|jks|keystore|kdbx)$/i;

const SECRET_PATH_SEGMENT_RE =
  /(?:^|\/)(?:\.ssh\/|\.aws\/credentials|\.gnupg\/|\.kube\/config|Library\/Keychains\/|etc\/shadow$)/i;

/**
 * Mira's own credential-bearing files (Core run token, plugin tokens, runtime auth, state DB with
 * device records). Anchored strictly to Mira home (`~/.mira`, `~/.mira-dev`, `$MIRA_HOME`),
 * never matching project-local `.mira/config.yml`.
 */
const MIRA_CREDENTIAL_REL_RE =
  /^(?:run\/|config\.ya?ml$|plugins\.ya?ml$|pi\/auth\.json$|state\.sqlite(?:-wal|-shm)?$|secretary\/|secrets\/)/i;
const MIRA_HOME_ANCHORED_RE =
  /^(?:\/(?:Users|home)\/[^/]+|\/root)\/\.mira(?:-[\w-]+)?\/(.*)$/i;
const MIRA_HOME_VAR_RE = /^\$\{?MIRA_HOME\}?\/(.*)$/;

function isMiraCredentialPath(trimmed: string, cwd?: string): boolean {
  const osHome = os.homedir().replace(/\\/g, "/").replace(/\/+$/, "");
  const envMiraHomeRaw = process.env.MIRA_HOME?.replace(/\\/g, "/").replace(/\/+$/, "");
  const resolvedMiraHome = envMiraHomeRaw
    ? path.resolve(cwd ?? process.cwd(), envMiraHomeRaw.replace(/^~(?=\/|$)/, osHome)).replace(/\\/g, "/")
    : undefined;

  // Handle unexpanded `$MIRA_HOME/...` (normalize relative segments like `../` and `//`)
  const varMatch = MIRA_HOME_VAR_RE.exec(trimmed);
  if (varMatch) {
    const normRel = path.posix.normalize(varMatch[1]!.replace(/^\/+/, ""));
    if (!normRel.startsWith("..") && MIRA_CREDENTIAL_REL_RE.test(normRel)) {
      return true;
    }
  }

  // Expand `~`, `$HOME`, `${HOME}`, `$MIRA_HOME`, `${MIRA_HOME}`, then resolve against `cwd`
  let expanded = trimmed
    .replace(/^~(?=\/|$)/, osHome)
    .replace(/^\$\{?HOME\}?(?=\/|$)/, osHome);
  if (resolvedMiraHome) {
    expanded = expanded.replace(/^\$\{?MIRA_HOME\}?(?=\/|$)/, resolvedMiraHome);
  }
  const resolved = path.resolve(cwd ?? process.cwd(), expanded).replace(/\\/g, "/");

  const anchored = MIRA_HOME_ANCHORED_RE.exec(resolved);
  if (anchored && MIRA_CREDENTIAL_REL_RE.test(anchored[1]!)) return true;

  const startsWithDir = (dir: string): boolean =>
    process.platform === "win32"
      ? resolved.toLowerCase().startsWith(`${dir.toLowerCase()}/`)
      : resolved.startsWith(`${dir}/`);

  if (osHome && startsWithDir(osHome)) {
    const underHome = resolved.slice(osHome.length + 1);
    const dotMira = /^\.mira(?:-[\w-]+)?\/(.*)$/i.exec(underHome);
    if (dotMira && MIRA_CREDENTIAL_REL_RE.test(dotMira[1]!)) return true;
  }

  if (resolvedMiraHome && startsWithDir(resolvedMiraHome)) {
    return MIRA_CREDENTIAL_REL_RE.test(resolved.slice(resolvedMiraHome.length + 1));
  }
  return false;
}

export function isSecretFilePath(rawPath: string, cwd?: string): boolean {
  const trimmed = rawPath.trim().replace(/\\/g, "/");
  if (!trimmed) return false;
  const base = path.posix.basename(trimmed);
  if (base === ".env" || (base.startsWith(".env.") && !ENV_TEMPLATE_BASENAME_RE.test(base))) {
    return true;
  }
  if (SECRET_BASENAME_RE.test(base) || SECRET_EXT_RE.test(base)) {
    return true;
  }
  if (SECRET_PATH_SEGMENT_RE.test(trimmed) || isMiraCredentialPath(trimmed, cwd)) {
    return true;
  }
  return false;
}

const SHELL_SECRET_READ_CMDS = new Set([
  "cat",
  "sqlite3",
  "head",
  "tail",
  "less",
  "more",
  "bat",
  "grep",
  "rg",
  "egrep",
  "fgrep",
  "awk",
  "sed",
  "cut",
  "tr",
  "sort",
  "uniq",
  "strings",
  "hexdump",
  "xxd",
  "od",
  "base64",
  "source",
  ".",
  "cp",
  "mv",
  "scp",
  "rsync",
  "curl",
  "wget",
  "python",
  "python3",
  "node",
  "bun",
  "ruby",
  "perl",
  "jq",
  "yq",
  "envsubst",
  "export",
]);

function isSecretReadShellSegment(seg: string, cwd?: string): boolean {
  if (KEYCHAIN_AND_VAULT_CMD_RE.test(seg)) {
    return true;
  }
  // Check input redirection from a secret file: `< .env`
  const redirMatch = /<\s*(?:"([^"]+)"|'([^']+)'|([^\s;|&<>]+))/.exec(seg);
  if (redirMatch) {
    const redirTarget = redirMatch[1] ?? redirMatch[2] ?? redirMatch[3] ?? "";
    if (isSecretFilePath(redirTarget, cwd)) {
      return true;
    }
  }
  const tokens = stripLeadingEnvAndWrappers(tokenizeShellSegment(seg));
  if (tokens.length === 0) return false;
  const cmd = path.basename(tokens[0]!).toLowerCase();
  if (!SHELL_SECRET_READ_CMDS.has(cmd)) {
    return false;
  }
  for (const tok of tokens.slice(1)) {
    if (tok.startsWith("-")) continue;
    // Strip common `key=value` or `@file` prefixes (e.g. curl -d @.env)
    const candidate = tok.startsWith("@") ? tok.slice(1) : tok;
    if (isSecretFilePath(candidate, cwd)) {
      return true;
    }
  }
  return false;
}

const DB_MIGRATION_CMD_RE =
  /\b(?:prisma\s+migrate\s+(?:deploy|reset)|drizzle-kit\s+(?:push|migrate|drop)|alembic\s+(?:upgrade|downgrade)|knex\s+migrate(?::latest|:up|:down|:rollback)?|typeorm\s+migration:(?:run|revert)|sequelize(?:-cli)?\s+db:migrate|flyway\s+(?:migrate|clean)|liquibase\s+(?:update|dropAll)|rails\s+db:(?:migrate|drop|reset)|(?:django-admin|manage\.py)\s+migrate|goose\s+(?:up|down|reset)|golang-migrate|migrate\s+[^\n]*\b(?:up|down|drop|force))\b/i;

const PROD_MIGRATION_DEFAULT_REMOTE_RE =
  /\b(?:prisma\s+migrate\s+deploy|flyway\s+clean|liquibase\s+dropAll)\b/i;

const SQL_IDENT_PART =
  String.raw`(?:\w+|"[^"\n]{1,128}"|` +
  "`[^`\\n]{1,128}`" +
  String.raw`|\[[^\]\n]{1,128}\])`;
const SQL_TABLE_REF = String.raw`${SQL_IDENT_PART}(?:\s*\.\s*${SQL_IDENT_PART})*`;

const DELETE_FROM_TARGET = String.raw`delete\s+from\s+(?:only\s+)?${SQL_TABLE_REF}(?:\s+(?:as\s+)?${SQL_IDENT_PART})?`;
const DELETE_WHERE_CLAUSE = String.raw`where\s+(?:1\s*=\s*1|true)\b`;

const DESTRUCTIVE_SQL_RE = new RegExp(
  String.raw`\b(?:drop\s+(?:table|database|schema|index)|truncate\s+table\b|${DELETE_FROM_TARGET}\s*(?:;|$|${DELETE_WHERE_CLAUSE})|alter\s+table\b[^\n]*\bdrop\b)`,
  "i",
);

/** WHERE-less DELETE closed by a shell quote/paren; only meaningful as SQL inside DB client payloads. */
const QUOTE_TERMINATED_DELETE_SQL_RE = new RegExp(
  String.raw`\b${DELETE_FROM_TARGET}\s*['"` + "`" + String.raw`)]`,
  "i",
);

const BARE_TRUNCATE_SQL_RE = /\btruncate\s+(?!table\b)(?:only\s+)?[a-z_"`[]/i;

const MONGO_DESTRUCTIVE_RE =
  /\.\s*(?:drop|dropDatabase|deleteMany|deleteOne|findOneAndDelete|remove)\s*\(/i;
const MONGO_BULK_WRITE_RE = /\.\s*bulkWrite\s*\(/i;
const MONGO_BULK_DELETE_OP_RE = /\bdelete(?:One|Many)?\s*:/i;

function matchesMongoDestructiveRaw(text: string): boolean {
  return (
    MONGO_DESTRUCTIVE_RE.test(text) ||
    (MONGO_BULK_WRITE_RE.test(text) && MONGO_BULK_DELETE_OP_RE.test(text))
  );
}

const LOCAL_DB_HOSTS: Readonly<Record<string, true>> = {
  localhost: true,
  "127.0.0.1": true,
  "::1": true,
  "[::1]": true,
  "0.0.0.0": true,
};

const DB_URL_RE =
  /(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|mssql|rediss?):\/\/([^\s'"`;|<>]+)/gi;

const CONNINFO_HOST_RE = /(?:^|[\s;])host=([^\s'"`;<>]+)/gi;

const NON_LOCAL_DB_ENV_OR_CLOUD_RE =
  /\b(?:NODE_ENV|RAILS_ENV|APP_ENV|ENV)\s*=\s*(?:prod|production|staging)\b|(?:^|\s)--env(?:=|\s+)(?:prod|production|staging)\b|\b(?:rds\.amazonaws\.com|supabase\.co|neon\.tech|psdb\.cloud|planetscale|render\.com|fly\.dev|heroku(?:app)?\.com|prod(?:uction)?[-_.]db|staging[-_.]db)\b/i;

const SQL_DB_CLI_CMDS = new Set([
  "mysql", "mariadb", "psql", "usql", "sqlcmd", "pgcli", "mycli", "sqlite3", "sqlite",
]);

function isSqlClientCommand(cmd: string): boolean {
  return SQL_DB_CLI_CMDS.has(cmd);
}

function isMongoClientCommand(cmd: string): boolean {
  return cmd === "mongo" || cmd === "mongosh";
}

function isRemoteDbCliCommand(cmd: string): boolean {
  return (
    (SQL_DB_CLI_CMDS.has(cmd) && cmd !== "sqlite3" && cmd !== "sqlite") ||
    isMongoClientCommand(cmd)
  );
}

function isDbClientCommand(cmd: string): boolean {
  return SQL_DB_CLI_CMDS.has(cmd) || isMongoClientCommand(cmd) || cmd === "redis-cli";
}

const NON_EXECUTING_SQL_TEXT_CMDS: Readonly<Record<string, true>> = {
  git: true,
  echo: true,
  printf: true,
  cat: true,
  head: true,
  tail: true,
  more: true,
  bat: true,
  ls: true,
  stat: true,
  wc: true,
  rg: true,
  grep: true,
  egrep: true,
  fgrep: true,
  diff: true,
  chmod: true,
  chown: true,
  touch: true,
  mkdir: true,
  cp: true,
  mv: true,
  ln: true,
  rm: true,
  rmdir: true,
  readlink: true,
  realpath: true,
  dirname: true,
  basename: true,
  file: true,
  which: true,
  type: true,
};

const SAFE_TEXT_GIT_SUBCOMMANDS: Readonly<Record<string, true>> = {
  commit: true,
  log: true,
  status: true,
  show: true,
  diff: true,
  grep: true,
  blame: true,
  shortlog: true,
  describe: true,
  "rev-parse": true,
  "ls-files": true,
  "ls-tree": true,
  "cat-file": true,
  branch: true,
  tag: true,
  add: true,
  restore: true,
};

const DANGEROUS_GIT_SUBCOMMANDS: Readonly<Record<string, true>> = {
  "filter-branch": true,
  difftool: true,
  mergetool: true,
  submodule: true,
  bisect: true,
  rebase: true,
  "send-email": true,
  config: true,
};

const DANGEROUS_GIT_FLAGS: Readonly<Record<string, true>> = {
  "-x": true,
  "-O": true,
  "--open-files-in-pager": true,
  "--ext-diff": true,
  "--exec": true,
  "--exec-path": true,
  "--upload-pack": true,
  "--receive-pack": true,
  "--tree-filter": true,
  "--index-filter": true,
  "--msg-filter": true,
  "--parent-filter": true,
  "--commit-filter": true,
  "--tag-name-filter": true,
  "--subdirectory-filter": true,
};

const EXECUTING_ENV_PREFIX_RE =
  /^(?:GIT_[A-Z0-9_]+|PAGER|LESSOPEN|LESSCLOSE|LESS|EDITOR|VISUAL|BROWSER|MANPAGER|LD_PRELOAD|LD_LIBRARY_PATH|DYLD_[A-Z0-9_]+|BASH_ENV|ENV|SHELL|PYTHONSTARTUP|PYTHONPATH|NODE_OPTIONS|PERL5OPT|PERL5LIB|RUBYOPT|SSH_ASKPASS|SUDO_ASKPASS)$/;

function hasExecutingEnvPrefix(
  rawTokens: readonly string[],
  strippedTokens: readonly string[],
): boolean {
  const commandToken = strippedTokens[0];
  if (!commandToken) return false;
  const commandIndex = rawTokens.indexOf(commandToken);
  const end = commandIndex === -1 ? rawTokens.length : commandIndex;
  for (let i = 0; i < end; i++) {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(rawTokens[i]!);
    if (match && EXECUTING_ENV_PREFIX_RE.test(match[1]!)) return true;
  }
  return false;
}

const RECURSIVELY_HANDLED_SQL_WRAPPER_CMDS: Readonly<Record<string, true>> = {
  ssh: true,
  docker: true,
  "docker-compose": true,
  kubectl: true,
  eval: true,
  find: true,
};

/**
 * Text/inspection commands whose arguments are data, not executed commands.
 * `sed`/`awk` are intentionally excluded because they can execute shell commands;
 * `git -c` and `rg --pre` are excluded for the same reason.
 */
function isNonExecutingSqlTextSegment(
  cmd: string,
  strippedTokens: readonly string[],
  seg: string,
  rawTokens: readonly string[],
): boolean {
  if (NON_EXECUTING_SQL_TEXT_CMDS[cmd] !== true) return false;
  if (
    seg.includes("$(") ||
    seg.includes("`") ||
    seg.includes("<(") ||
    seg.includes(">(")
  ) {
    return false;
  }
  if (hasExecutingEnvPrefix(rawTokens, strippedTokens)) return false;
  if (cmd === "bat") {
    for (const tok of strippedTokens.slice(1)) {
      if (tok === "--pager" || tok.startsWith("--pager=")) return false;
    }
  }
  if (cmd === "git") {
    let subcommand: string | null = null;
    for (let i = 1; i < strippedTokens.length; i++) {
      const tok = strippedTokens[i]!;
      const flagKey = tok.includes("=") ? tok.slice(0, tok.indexOf("=")) : tok;
      if (tok === "-c" || tok === "--config-env" || tok.startsWith("--config-env=")) {
        return false;
      }
      if (tok === "-C" || tok === "--git-dir" || tok === "--work-tree" || tok === "--namespace") {
        i += 1;
        continue;
      }
      if (tok.startsWith("--git-dir=") || tok.startsWith("--work-tree=") || tok.startsWith("--namespace=")) {
        continue;
      }
      if (!tok.startsWith("-")) {
        subcommand = tok;
        break;
      }
      if (
        DANGEROUS_GIT_FLAGS[flagKey] === true ||
        tok.startsWith("-O") ||
        tok.startsWith("--exec-path=") ||
        tok.startsWith("--upload-pack=") ||
        tok.startsWith("--receive-pack=") ||
        tok.startsWith("--open-files-in-pager=") ||
        tok.startsWith("--ext-diff=")
      ) {
        return false;
      }
    }
    if (
      !subcommand ||
      DANGEROUS_GIT_SUBCOMMANDS[subcommand] === true ||
      SAFE_TEXT_GIT_SUBCOMMANDS[subcommand] !== true
    ) {
      return false;
    }
    for (const tok of strippedTokens.slice(1)) {
      const flagKey = tok.includes("=") ? tok.slice(0, tok.indexOf("=")) : tok;
      if (
        DANGEROUS_GIT_FLAGS[flagKey] === true ||
        tok === "-c" ||
        tok.startsWith("-O") ||
        tok.startsWith("--config-env") ||
        tok.startsWith("--exec-path") ||
        tok.startsWith("--upload-pack") ||
        tok.startsWith("--receive-pack") ||
        tok.startsWith("--open-files-in-pager") ||
        tok.startsWith("--ext-diff")
      ) {
        return false;
      }
    }
  }
  if (cmd === "rg") {
    for (const tok of strippedTokens.slice(1)) {
      if (tok === "--pre" || tok.startsWith("--pre=") || tok === "--hostname-bin") {
        return false;
      }
    }
  }
  if (cmd === "diff") {
    for (const tok of strippedTokens.slice(1)) {
      if (tok === "--to-command" || tok.startsWith("--to-command=")) return false;
    }
  }
  return true;
}

const SHORT_SQL_EXEC_FLAG_RE = /^-[a-zA-Z]*[ceQq](.+)$/s;

/**
 * Union fail-closed destructive DB detection:
 * - For SQL and Mongo client segments / upstream pipeline segments, destructive regexes run on
 *   BOTH the raw segment text (including inlined heredoc bodies and unstripped string/regex
 *   literals or comments) AND the decoded/extracted command payloads. Parsing only adds detections
 *   and never exempts matches.
 * - Known limitation: read-only SQL/JS queries whose string or regex literals contain destructive
 *   patterns (e.g. `psql -h prod -c "SELECT 'truncate old logs'"` or `mongosh --eval 'db.x.find({t:"a.drop()"})'`)
 *   are conservatively gated.
 * - Exception: SQL destructive regexes are NOT applied to `redis-cli`, so commands like
 *   `redis-cli -h prod SET msg "truncate old logs"` remain allowed.
 */
function matchesDestructiveSqlRaw(text: string): boolean {
  return (
    DESTRUCTIVE_SQL_RE.test(text) ||
    BARE_TRUNCATE_SQL_RE.test(text) ||
    QUOTE_TERMINATED_DELETE_SQL_RE.test(text)
  );
}

interface CommentStripOptions {
  readonly nestedBlock: boolean;
  readonly backslashEscapes: boolean;
  readonly doubledQuoteEscapes: boolean;
  readonly stripDoubleDash: boolean;
  readonly stripHash: boolean;
  readonly stripJsLineComments: boolean;
  readonly sqlDollarQuotes: boolean;
}

/**
 * Quote-aware comment normalization for SQL/JS payloads. String literals
 * (single/double/backtick quotes, plus PostgreSQL `$tag$...$tag$` bodies) are
 * copied verbatim so `/*`, `--`, `//` inside them are never treated as comments.
 * Comments are replaced with a single space so `DROP/**\/TABLE` still splits
 * into two tokens instead of gluing them together.
 */
function stripCommentsQuoteAware(
  text: string,
  options: CommentStripOptions,
): string {
  const n = text.length;
  let out = "";
  let i = 0;
  const dollarTagRe = /\$([^\s$]*)\$/y;
  while (i < n) {
    const ch = text[i]!;
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      out += ch;
      i++;
      while (i < n) {
        const c = text[i]!;
        if (options.backslashEscapes && c === "\\" && i + 1 < n) {
          out += c + text[i + 1]!;
          i += 2;
          continue;
        }
        out += c;
        i++;
        if (c === quote) {
          if (options.doubledQuoteEscapes && text[i] === quote) {
            out += quote;
            i++;
            continue;
          }
          break;
        }
      }
      continue;
    }
    if (options.sqlDollarQuotes && ch === "$") {
      dollarTagRe.lastIndex = i;
      const tagMatch = dollarTagRe.exec(text);
      if (tagMatch) {
        const tag = tagMatch[0];
        const end = text.indexOf(tag, i + tag.length);
        if (end === -1) {
          out += text.slice(i);
          break;
        }
        out += text.slice(i, end + tag.length);
        i = end + tag.length;
        continue;
      }
    }
    if (ch === "/" && text[i + 1] === "*") {
      if (
        options.sqlDollarQuotes &&
        (text[i + 2] === "!" || (text[i + 2] === "M" && text[i + 3] === "!"))
      ) {
        // MySQL version comments (`/*!50000 ... */`) execute their body.
        let j = i + (text[i + 2] === "M" ? 4 : 3);
        while (j < n && /\d/.test(text[j]!)) j++;
        out += " ";
        i = j;
        continue;
      }
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (options.nestedBlock && text[i] === "/" && text[i + 1] === "*") {
          depth++;
          i += 2;
          continue;
        }
        if (text[i] === "*" && text[i + 1] === "/") {
          depth--;
          i += 2;
          continue;
        }
        i++;
      }
      out += " ";
      continue;
    }
    if (ch === "*" && text[i + 1] === "/") {
      // Stray terminator (e.g. closing a version comment body).
      out += " ";
      i += 2;
      continue;
    }
    if (options.stripDoubleDash && ch === "-" && text[i + 1] === "-") {
      let j = i + 2;
      while (j < n && text[j] !== "\n" && text[j] !== "\r") j++;
      out += " ";
      i = j;
      continue;
    }
    if (options.stripHash && ch === "#") {
      let j = i + 1;
      while (j < n && text[j] !== "\n" && text[j] !== "\r") j++;
      out += " ";
      i = j;
      continue;
    }
    if (
      options.stripJsLineComments &&
      ch === "/" &&
      text[i + 1] === "/" &&
      text[i - 1] !== ":"
    ) {
      let j = i + 2;
      while (j < n && text[j] !== "\n" && text[j] !== "\r") j++;
      out += " ";
      i = j;
      continue;
    }
    if (options.stripJsLineComments && text.startsWith("<!--", i)) {
      let j = i + 4;
      while (j < n && text[j] !== "\n" && text[j] !== "\r") j++;
      out += " ";
      i = j;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function stripNestedSqlBlockComments(text: string): string {
  let out = "";
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "/" && text[i + 1] === "*") {
      if (
        depth === 0 &&
        (text[i + 2] === "!" || (text[i + 2] === "M" && text[i + 3] === "!"))
      ) {
        i += text[i + 2] === "M" ? 3 : 2;
        while (i + 1 < text.length && /\d/.test(text[i + 1]!)) i++;
        out += " ";
        continue;
      }
      depth++;
      out += " ";
      i++;
      continue;
    }
    if (text[i] === "*" && text[i + 1] === "/") {
      if (depth > 0) depth--;
      out += " ";
      i++;
      continue;
    }
    if (depth === 0) out += text[i]!;
  }
  return out;
}

function matchesDestructiveSql(text: string): boolean {
  if (matchesDestructiveSqlRaw(text)) return true;
  const hasBlock = text.includes("/*");
  const hasDoubleDash = text.includes("--");
  const hasHash = text.includes("#");
  if (!hasBlock && !hasDoubleDash && !hasHash) return false;

  // Legacy quote-unaware views are kept in the union: if a quote/dollar tag is
  // misread (identifiers with `$`, non-ASCII dollar tags, generator languages,
  // command substitution, unclosed quotes), these still split `DROP/**/TABLE`.
  const flatBlockOnly = hasBlock
    ? text
        .replace(/\/\*M?!\d*([\s\S]*?)\*\//g, " $1 ")
        .replace(/\/\*[\s\S]*?(?:\*\/|$)/g, " ")
    : text;
  if (hasBlock && matchesDestructiveSqlRaw(flatBlockOnly)) return true;

  const nestedBlockOnly = hasBlock ? stripNestedSqlBlockComments(text) : text;
  if (hasBlock && matchesDestructiveSqlRaw(nestedBlockOnly)) return true;

  if (hasDoubleDash) {
    if (matchesDestructiveSqlRaw(flatBlockOnly.replace(/--[^\r\n]*/g, " "))) {
      return true;
    }
  }
  if (hasDoubleDash || hasHash) {
    if (
      matchesDestructiveSqlRaw(
        nestedBlockOnly.replace(/--[^\r\n]*|#[^\r\n]*/g, " "),
      )
    ) {
      return true;
    }
  }

  const trySqlView = (
    nestedBlock: boolean,
    backslashEscapes: boolean,
    stripDoubleDash: boolean,
    stripHash: boolean,
  ): boolean => {
    const view = stripCommentsQuoteAware(text, {
      nestedBlock,
      backslashEscapes,
      doubledQuoteEscapes: true,
      stripDoubleDash,
      stripHash,
      stripJsLineComments: false,
      sqlDollarQuotes: true,
    });
    return view !== text && matchesDestructiveSqlRaw(view);
  };

  // Union both SQL string-escape conventions (MySQL backslash escapes vs standard
  // doubled quotes) so a quote interpretation mismatch never hides a statement.
  for (const backslashEscapes of [true, false]) {
    if (hasBlock) {
      if (trySqlView(false, backslashEscapes, false, false)) return true;
      if (trySqlView(true, backslashEscapes, false, false)) return true;
    }
    if (hasDoubleDash) {
      if (trySqlView(false, backslashEscapes, true, false)) return true;
      if (trySqlView(true, backslashEscapes, true, false)) return true;
    }
    if (hasHash) {
      if (trySqlView(true, backslashEscapes, hasDoubleDash, true)) return true;
    }
  }
  return false;
}

function matchesDestructiveMongo(text: string): boolean {
  if (matchesMongoDestructiveRaw(text)) return true;
  const hasBlock = text.includes("/*");
  const hasLine = text.includes("//") || text.includes("<!--");
  if (!hasBlock && !hasLine) return false;

  // Legacy quote-unaware views are kept in the union: JS regex literals and
  // template interpolation can confuse the quote-aware lexer.
  if (hasBlock) {
    const legacyBlockOnly = text.replace(/\/\*[\s\S]*?(?:\*\/|$)/g, " ");
    if (matchesMongoDestructiveRaw(legacyBlockOnly)) return true;
  }
  if (hasLine) {
    const legacyNormalized = text.replace(
      /\/\*[\s\S]*?(?:\*\/|$)|(?<!:)\/\/[^\r\n]*|<!--[^\r\n]*/g,
      " ",
    );
    if (matchesMongoDestructiveRaw(legacyNormalized)) return true;
  }

  const stripView = (stripJsLineComments: boolean): string =>
    stripCommentsQuoteAware(text, {
      nestedBlock: false,
      backslashEscapes: true,
      doubledQuoteEscapes: false,
      stripDoubleDash: false,
      stripHash: false,
      stripJsLineComments,
      sqlDollarQuotes: false,
    });

  // Union with block-comment-only view so `//` inside string literals
  // (e.g. `x='//';db.users.drop/*x*/()`) never swallows trailing `.drop()`.
  if (hasBlock) {
    const blockOnly = stripView(false);
    if (blockOnly !== text && matchesMongoDestructiveRaw(blockOnly)) return true;
  }
  if (!hasLine) return false;
  const commentNormalized = stripView(true);
  return commentNormalized !== text && matchesMongoDestructiveRaw(commentNormalized);
}

function hasSqlClientDestructivePayload(
  rawSeg: string,
  strippedTokens: readonly string[],
): boolean {
  if (matchesDestructiveSql(rawSeg)) return true;
  return strippedTokens.slice(1).some((tok) => {
    if (matchesDestructiveSql(tok)) return true;
    const attached = SHORT_SQL_EXEC_FLAG_RE.exec(tok)?.[1];
    return Boolean(attached && matchesDestructiveSql(attached));
  });
}

function hasMongoClientDestructivePayload(
  rawSeg: string,
  strippedTokens: readonly string[],
): boolean {
  return (
    matchesDestructiveMongo(rawSeg) ||
    strippedTokens.slice(1).some((tok) => matchesDestructiveMongo(tok))
  );
}

const PRINTF_MAX_ROUNDS = 4_096;
const PRINTF_MAX_OUTPUT_CHARS = 65_536;
const PRINTF_SPEC_TAIL_RE =
  /^(?:\d+\$)?[-+ #0']*(?:\d+|\*(?:\d+\$)?)?(?:\.(?:\d+|\*(?:\d+\$)?)?)?([a-zA-Z])/;
type PrintfPart = string | 0 | 1; // string = literal, 0 = %s slot, 1 = %b slot

function renderPrintfPayload(
  format: string,
  args: readonly string[],
): { readonly text: string; readonly complete: boolean } {
  const parts: PrintfPart[] = [];
  let lit = "";
  let slotCount = 0;
  let complete = true;
  const hasBackslash = format.includes("\\");
  for (let pos = 0; pos < format.length; ) {
    const pIdx = format.indexOf("%", pos);
    const bIdx = hasBackslash ? format.indexOf("\\", pos) : -1;
    const nextSpecial =
      pIdx === -1 ? bIdx : bIdx === -1 ? pIdx : Math.min(pIdx, bIdx);
    if (nextSpecial === -1) {
      lit += format.slice(pos);
      break;
    }
    if (nextSpecial > pos) lit += format.slice(pos, nextSpecial);
    pos = nextSpecial;
    if (format[pos] === "\\") {
      if (format[pos + 1] === "c") {
        complete = false;
        break;
      }
      const decoded = decodeOneCStringEscape(format, pos, false);
      lit += decoded.char;
      pos = decoded.nextIndex + 1;
      continue;
    }
    const next = format[pos + 1];
    if (next === "%") {
      lit += "%";
      pos += 2;
    } else if (next === "s") {
      if (lit) {
        parts.push(lit);
        lit = "";
      }
      parts.push(0);
      slotCount++;
      pos += 2;
    } else {
      // Non-plain-%s directives (`%q`, `%b`, `%c`, width/precision/positional) mark incomplete so raw args are also checked.
      complete = false;
      const specMatch = PRINTF_SPEC_TAIL_RE.exec(format.slice(pos + 1, pos + 65));
      if (specMatch) {
        if (specMatch[1] !== "n") {
          if (lit) {
            parts.push(lit);
            lit = "";
          }
          parts.push(specMatch[1] === "b" ? 1 : 0);
          slotCount++;
        }
        pos += 1 + specMatch[0].length;
      } else {
        lit += "%";
        pos++;
      }
    }
  }
  if (lit) parts.push(lit);

  const chunks: string[] = [];
  let totalLen = 0;
  let argIdx = 0;
  let rounds = 0;
  outer: do {
    if (rounds++ >= PRINTF_MAX_ROUNDS) {
      complete = false;
      break;
    }
    for (const part of parts) {
      const piece =
        typeof part === "string"
          ? part
          : part === 1
            ? decodeShellCStringEscapes(args[argIdx++] ?? "", true)
            : (args[argIdx++] ?? "");
      if (!piece) continue;
      if (totalLen + piece.length > PRINTF_MAX_OUTPUT_CHARS) {
        if (totalLen < PRINTF_MAX_OUTPUT_CHARS) {
          chunks.push(piece.slice(0, PRINTF_MAX_OUTPUT_CHARS - totalLen));
        }
        complete = false;
        break outer;
      }
      chunks.push(piece);
      totalLen += piece.length;
    }
  } while (slotCount > 0 && argIdx < args.length);

  return { text: chunks.join(""), complete };
}

function extractUpstreamPayloadTexts(
  strippedTokens: readonly string[],
  cmd: string,
): string[] {
  if (strippedTokens.length <= 1) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  const pushUnique = (text: string): void => {
    if (text && !seen.has(text)) {
      seen.add(text);
      out.push(text);
    }
  };
  const pushWithDecoded = (text: string, allowLeadingZeroOctal = false): void => {
    if (!text) return;
    pushUnique(text);
    if (!text.includes("\\")) return;
    pushUnique(decodeShellCStringEscapes(text, allowLeadingZeroOctal));
    if (allowLeadingZeroOctal) {
      pushUnique(decodeShellCStringEscapes(text, false));
    }
  };

  if (cmd === "echo") {
    let start = 1;
    while (start < strippedTokens.length && /^-[neE]+$/.test(strippedTokens[start]!)) start++;
    pushWithDecoded(strippedTokens.slice(start).join(" "), true);
    return out;
  }

  if (cmd === "printf") {
    let i = 1;
    while (i < strippedTokens.length && strippedTokens[i]!.startsWith("-")) {
      const tok = strippedTokens[i]!;
      if (tok === "--") {
        i++;
        break;
      }
      i += tok === "-v" ? 2 : 1;
    }
    if (i < strippedTokens.length) {
      const fmtArgs = strippedTokens.slice(i + 1);
      const rendered = renderPrintfPayload(strippedTokens[i]!, fmtArgs);
      pushUnique(rendered.text);
      if (!rendered.complete) {
        for (const arg of fmtArgs) pushWithDecoded(arg, true);
      }
    }
    return out;
  }

  for (let i = 1; i < strippedTokens.length; i++) {
    const tok = strippedTokens[i]!;
    if (tok.startsWith("-")) continue;
    pushWithDecoded(tok);
  }
  return out;
}

const REDIS_CLI_VALUE_OPTIONS = new Set([
  "-h", "-p", "-s", "-a", "-n", "-r", "-i", "-d", "-u", "-t", "-M",
  "--host", "--port", "--unix-socket", "--user", "--pass", "--password",
  "--db", "--repeat", "--interval", "--uri", "--delimiter", "--pattern",
  "--quoted-pattern", "--count", "--eval", "--cacert", "--cacertdir",
  "--cert", "--key", "--sni", "--tls-ca-cert", "--tls-ca-cert-dir",
  "--tls-cert", "--tls-key", "--tls-ciphers", "--tls-ciphersuites",
  "--tls-protocols", "--memkeys-samples", "--intrinsic-latency",
]);

const REDIS_CLI_BOOL_OPTIONS = new Set([
  "-c", "-x", "-e", "-v", "-4", "-6", "--", "--raw", "--no-raw", "--csv",
  "--json", "--quoted-json", "--tls", "--insecure", "--cluster", "--verbose",
  "--no-auth-warning", "--askpass", "--stat", "--bigkeys", "--memkeys",
  "--hotkeys", "--scan", "--pipe", "--latency", "--latency-history",
  "--latency-dist", "--slave", "--replica",
]);

const REDIS_DESTRUCTIVE_LINE_RE =
  /^[^\S\r\n\u2028\u2029]*(?:flushall|flushdb|evalsha|eval|fcall|unlink|del)\b/im;
const REDIS_DESTRUCTIVE_WORD_RE =
  /\b(?:flushall|flushdb|evalsha|eval|fcall|unlink|del)\b/i;
const REDIS_INLINE_STDIN_DESTRUCTIVE_RE =
  /(?:<<-?\s*\S+\s+|<<<\s*)['"]?\s*(?:flushall|flushdb|evalsha|eval|fcall|unlink|del)\b/i;

function isRedisDestructivePayloadToken(token: string): boolean {
  if (REDIS_DESTRUCTIVE_LINE_RE.test(token)) return true;
  if (!token.includes("\\")) return false;
  return REDIS_DESTRUCTIVE_LINE_RE.test(decodeShellCStringEscapes(token));
}

function redisCliCommandIsDestructive(
  rawSeg: string,
  strippedTokens: readonly string[],
): boolean {
  if (
    REDIS_DESTRUCTIVE_LINE_RE.test(rawSeg) ||
    REDIS_INLINE_STDIN_DESTRUCTIVE_RE.test(rawSeg)
  ) {
    return true;
  }
  let sawFirstPositional = false;
  let skipNext = false;
  let afterUnknownFlag = false;
  for (let i = 1; i < strippedTokens.length; i++) {
    const tok = strippedTokens[i]!;
    if (tok === "<<<") {
      const body = strippedTokens[i + 1];
      if (body && isRedisDestructivePayloadToken(body)) return true;
      skipNext = false;
      afterUnknownFlag = false;
      i += 1;
      continue;
    }
    if (tok === "<<" || tok === "<<-") {
      const body = strippedTokens[i + 2];
      if (body && isRedisDestructivePayloadToken(body)) return true;
      skipNext = false;
      afterUnknownFlag = false;
      i += 2;
      continue;
    }
    if (skipNext) {
      skipNext = false;
      continue;
    }
    if (/^\d*(?:>>?|<|[<>]&|&>>?)$/.test(tok)) {
      i += 1;
      continue;
    }
    if (/^\d*(?:>>?|<|[<>]&|&>>?).+/.test(tok)) {
      continue;
    }
    if (/^\d+$/.test(tok)) {
      const next = strippedTokens[i + 1];
      if (next === "<<" || next === "<<-" || next === "<<<") continue;
    }
    if (tok.startsWith("-")) {
      const lower = tok.toLowerCase();
      if (lower === "--eval" || lower.startsWith("--eval=")) {
        // Script contents cannot be statically inspected; fail closed like EVAL.
        return true;
      }
      if (lower.includes("=") || /^-[hspanduri].+/.test(tok)) {
        afterUnknownFlag = false;
      } else if (REDIS_CLI_VALUE_OPTIONS.has(lower)) {
        skipNext = true;
        afterUnknownFlag = false;
      } else if (REDIS_CLI_BOOL_OPTIONS.has(lower)) {
        afterUnknownFlag = false;
      } else {
        afterUnknownFlag = true;
      }
      continue;
    }
    if (!sawFirstPositional) {
      if (isRedisDestructivePayloadToken(tok)) return true;
      if (afterUnknownFlag) {
        afterUnknownFlag = false;
      } else {
        sawFirstPositional = true;
      }
    }
  }
  return false;
}

interface ShellCommandInfo {
  readonly seg: string;
  readonly tokens: readonly string[];
  readonly strippedTokens: readonly string[];
  readonly cmd: string;
}

function shellCommandInfo(seg: string): ShellCommandInfo {
  const tokens = tokenizeShellSegment(seg);
  const strippedTokens = stripLeadingEnvAndWrappers(tokens);
  const cmd = strippedTokens[0] ? path.basename(strippedTokens[0]).toLowerCase() : "";
  return { seg, tokens, strippedTokens, cmd };
}

const LOCAL_SQLITE_RE =
  /\bsqlite3?\b|:memory:|\.(?:sqlite3?|db)(?:\s|$|['"`)]|$)/i;

function isLocalDbHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  if (LOCAL_DB_HOSTS[normalized] === true) {
    return true;
  }
  return (
    normalized.startsWith("/") ||
    normalized.startsWith("%2f") ||
    normalized.startsWith("unix(") ||
    normalized.endsWith(".sock")
  );
}

function hasLocalUnixSocketFlag(tokens: readonly string[], cmd: string): boolean {
  const shortFlag =
    cmd === "mysql" || cmd === "mariadb" || cmd === "mycli"
      ? "-S"
      : cmd === "redis-cli"
        ? "-s"
        : "";
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    const lower = tok.toLowerCase();
    const hasNext = Boolean(tokens[i + 1]?.trim());
    if (
      (shortFlag &&
        ((tok === shortFlag && hasNext) ||
          (tok.startsWith(shortFlag) && tok.slice(2).trim().length > 0))) ||
      ((lower === "--socket" || lower === "--unix-socket") && hasNext) ||
      (lower.startsWith("--socket=") && tok.slice(9).trim().length > 0) ||
      (lower.startsWith("--unix-socket=") && tok.slice(14).trim().length > 0) ||
      lower === "--protocol=socket" ||
      (lower === "--protocol" && tokens[i + 1]?.toLowerCase() === "socket")
    ) {
      return true;
    }
  }
  return false;
}

function decodeUrlComponent(value: string): string {
  try {
    return decodeURIComponent(value.replace(/\+/g, "%20"));
  } catch {
    return value;
  }
}

const MONGO_CLIENT_VALUE_OPTIONS: Readonly<Record<string, true>> = {
  "--host": true,
  "--port": true,
  "--username": true,
  "-u": true,
  "--password": true,
  "-p": true,
  "--authenticationDatabase": true,
  "--authenticationMechanism": true,
  "--eval": true,
  "-e": true,
  "--file": true,
  "-f": true,
  "--tlsCAFile": true,
  "--tlsCertificateKeyFile": true,
  "--tlsCertificateKeyFilePassword": true,
  "--tlsCRLFile": true,
  "--apiVersion": true,
  "--javascriptProtection": true,
};

const MYSQL_LIKE_CMDS: Readonly<Record<string, true>> = {
  mysql: true,
  mariadb: true,
  mycli: true,
};
const PSQL_LIKE_CMDS: Readonly<Record<string, true>> = {
  psql: true,
  pgcli: true,
};

const MYSQL_SHORT_VALUE_OPTIONS: Readonly<Record<string, true>> = {
  D: true, e: true, h: true, O: true, P: true, p: true, S: true, T: true, u: true,
};
const PSQL_SHORT_VALUE_OPTIONS: Readonly<Record<string, true>> = {
  c: true, d: true, f: true, F: true, h: true, L: true, o: true, p: true, P: true,
  R: true, T: true, U: true, v: true,
};

const HOST_SOURCE_LONG_OPTIONS = [
  "login-path",
  "defaults-file",
  "defaults-extra-file",
  "defaults-group-suffix",
] as const;

function isHostSourceLongOption(name: string): boolean {
  if (!name) return false;
  return HOST_SOURCE_LONG_OPTIONS.some((opt) => opt.startsWith(name));
}

/**
 * Recognizes option spellings that make the effective DB host unknowable:
 * `--loose-`/`--maximum-` wrappers, long-option prefix abbreviations (`--hos=`),
 * host-source config options (`--login-path`, `--defaults*-file`), and merged
 * short-option clusters containing `-h` (`-Bhprod`, `psql -Xhprod`).
 */
function isUnknownHostOptionToken(tok: string, cmd: string): boolean {
  if (!isRemoteDbCliCommand(cmd)) return false;
  if (tok.startsWith("--")) {
    const lower = tok.toLowerCase();
    if (lower.startsWith("--loose-") || lower.startsWith("--maximum-")) {
      return true;
    }
    if (lower.startsWith("--h") && lower !== "--host" && !lower.startsWith("--host=")) {
      return true;
    }
    const eqIdx = lower.indexOf("=");
    const name = lower.slice(2, eqIdx === -1 ? undefined : eqIdx);
    return isHostSourceLongOption(name);
  }
  if (!tok.startsWith("-") || tok.length <= 2) return false;
  const valueOptions = MYSQL_LIKE_CMDS[cmd] === true
    ? MYSQL_SHORT_VALUE_OPTIONS
    : PSQL_LIKE_CMDS[cmd] === true
      ? PSQL_SHORT_VALUE_OPTIONS
      : null;
  if (!valueOptions) return false;
  for (let i = 1; i < tok.length; i++) {
    const ch = tok[i]!;
    if (ch === "h") return true;
    if (valueOptions[ch] === true) return false;
  }
  return false;
}

function extractMongoPositionalHost(token: string): string | null {
  if (/^mongodb(?:\+srv)?:\/\//i.test(token)) return null;
  let rest = token;
  const queryIdx = rest.search(/[?#]/);
  if (queryIdx !== -1) rest = rest.slice(0, queryIdx);
  const atIdx = rest.lastIndexOf("@");
  if (atIdx !== -1) rest = rest.slice(atIdx + 1);
  const slashIdx = rest.indexOf("/");
  const hostPort = slashIdx === -1 ? rest : rest.slice(0, slashIdx);
  if (!hostPort) return null;
  const host = hostPort.startsWith("[")
    ? hostPort.replace(/\]:\d+$/, "]")
    : hostPort.replace(/:\d+$/, "");
  return host || null;
}

function inspectDbTargets(
  seg: string,
  tokens: readonly string[],
): "remote" | "local" | "unknown" {
  const stripped = stripLeadingEnvAndWrappers(tokens);
  const cmd = stripped[0] ? path.basename(stripped[0]).toLowerCase() : "";
  const isSqlcmd = cmd === "sqlcmd";

  if (NON_LOCAL_DB_ENV_OR_CLOUD_RE.test(seg)) {
    return "remote";
  }

  let foundLocal = false;
  let sawUnknownHostAbbrev = false;

  DB_URL_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = DB_URL_RE.exec(seg)) !== null) {
    const rest = match[1] ?? "";
    const qIdx = rest.search(/[?#]/);
    const preQuery = qIdx === -1 ? rest : rest.slice(0, qIdx);
    const atIdx = preQuery.lastIndexOf("@");
    const afterAt = atIdx === -1 ? preQuery : preQuery.slice(atIdx + 1);
    const slashIdx = afterAt.indexOf("/");
    const hostPort = slashIdx === -1 ? afterAt : afterAt.slice(0, slashIdx);
    const host = hostPort.startsWith("[")
      ? hostPort.replace(/\]:\d+$/, "]")
      : hostPort.replace(/:\d+$/, "");
    if (host !== "" && !isLocalDbHost(host)) {
      return "remote";
    }
    foundLocal = true;

    // libpq/MySQL/Mongo connection URLs may override the host via query params
    // (e.g. `postgresql://localhost/db?host=prod-host`).
    const queryIdx = rest.indexOf("?");
    if (queryIdx !== -1) {
      const hashIdx = rest.indexOf("#", queryIdx);
      const query = rest.slice(queryIdx + 1, hashIdx === -1 ? undefined : hashIdx);
      for (const pair of query.split("&")) {
        const eqIdx = pair.indexOf("=");
        if (eqIdx === -1) continue;
        const key = decodeUrlComponent(pair.slice(0, eqIdx)).toLowerCase();
        if (key !== "host" && key !== "hostaddr") continue;
        const value = decodeUrlComponent(pair.slice(eqIdx + 1));
        for (const h of value.split(",")) {
          const trimmed = h.trim();
          if (!trimmed) continue;
          if (!isLocalDbHost(trimmed)) {
            return "remote";
          }
          foundLocal = true;
        }
      }
    }
  }

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    let hostVal: string | undefined;

    if (tok === "-h" || tok === "--host" || (isSqlcmd && (tok === "-S" || tok === "--server"))) {
      hostVal = tokens[i + 1];
      if (hostVal !== undefined) i++;
    } else if (tok.startsWith("--host=") || (isSqlcmd && tok.startsWith("--server="))) {
      hostVal = tok.slice(tok.indexOf("=") + 1);
    } else if (tok.startsWith("-h=")) {
      hostVal = tok.slice("-h=".length);
    } else if (tok.startsWith("-h") && !tok.startsWith("--") && tok.length > 2) {
      hostVal = tok.slice(2);
    } else if (isSqlcmd && tok.startsWith("-S") && !tok.startsWith("--") && tok.length > 2) {
      hostVal = tok.startsWith("-S=") ? tok.slice(3) : tok.slice(2);
    } else if (isUnknownHostOptionToken(tok, cmd)) {
      // Ambiguous host sources (option abbreviations, merged short options,
      // --loose-/--maximum- wrappers, login-path/defaults files): fail closed
      // instead of falling through to a local target.
      sawUnknownHostAbbrev = true;
    } else if (/^(?:PGHOST|MYSQL_HOST)=/i.test(tok)) {
      hostVal = tok.slice(tok.indexOf("=") + 1);
    }

    if (hostVal !== undefined) {
      const trimmed = hostVal.trim();
      if (!trimmed || !isLocalDbHost(trimmed)) {
        return "remote";
      }
      foundLocal = true;
      continue;
    }

    CONNINFO_HOST_RE.lastIndex = 0;
    let connMatch: RegExpExecArray | null;
    while ((connMatch = CONNINFO_HOST_RE.exec(tok)) !== null) {
      const h = (connMatch[1] ?? "").trim();
      if (!h || !isLocalDbHost(h)) {
        return "remote";
      }
      foundLocal = true;
    }
  }

  if (isMongoClientCommand(cmd)) {
    let afterDoubleDash = false;
    for (let i = 1; i < stripped.length; i++) {
      const tok = stripped[i]!;
      if (afterDoubleDash) {
        const host = extractMongoPositionalHost(tok);
        if (host) {
          if (!isLocalDbHost(host)) return "remote";
          foundLocal = true;
        }
        continue;
      }
      if (tok === "--") {
        afterDoubleDash = true;
        continue;
      }
      if (tok === "<<" || tok === "<<-") {
        i += 2;
        continue;
      }
      if (tok === "<<<") {
        i += 1;
        continue;
      }
      if (/^\d*(?:>>?|<|[<>]&|&>>?)$/.test(tok)) {
        i += 1;
        continue;
      }
      if (/^\d*(?:>>?|<|[<>]&|&>>?).+/.test(tok)) continue;
      if (tok.startsWith("-")) {
        if (!tok.includes("=") && MONGO_CLIENT_VALUE_OPTIONS[tok] === true) i += 1;
        continue;
      }
      // mongosh/mongo positional address (e.g. `prod.example.com/db`) overrides or
      // accompanies `--host`; a non-local host form must never be judged local.
      const host = extractMongoPositionalHost(tok);
      if (!host) continue;
      if (!isLocalDbHost(host)) return "remote";
      foundLocal = true;
    }
  }

  if (sawUnknownHostAbbrev) {
    return "unknown";
  }

  if (foundLocal) {
    return "local";
  }

  if (hasLocalUnixSocketFlag(tokens, cmd)) {
    return "local";
  }

  if (cmd === "sqlite3" || cmd === "sqlite") {
    return "local";
  }
  if (!isRemoteDbCliCommand(cmd) && LOCAL_SQLITE_RE.test(seg)) {
    return "local";
  }

  return "unknown";
}

const DB_CLIENT_FILE_OPTIONS: Readonly<Record<string, true>> = {
  "-f": true,
  "--file": true,
};
const SQLCMD_FILE_OPTIONS: Readonly<Record<string, true>> = {
  "-i": true,
  "--input-file": true,
};

function isOpaqueStdinFileValue(value: string | undefined): boolean {
  if (value === undefined) return false;
  const trimmed = value.trim().replace(/^['"]|['"]$/g, "");
  if (!trimmed) return false;
  if (
    trimmed === "-" ||
    trimmed === "/dev/null" ||
    trimmed === "/dev/stdin" ||
    trimmed === "NUL"
  ) {
    return false;
  }
  if (trimmed.startsWith("&")) return false;
  return true;
}

function hasOpaqueStdinRedirection(tokens: readonly string[]): boolean {
  for (let i = 1; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (tok === "<<" || tok === "<<-") {
      i += 2;
      continue;
    }
    if (tok === "<<<") {
      i += 1;
      continue;
    }
    if (tok === "<" || tok === "0<") {
      if (isOpaqueStdinFileValue(tokens[i + 1])) return true;
      i += 1;
      continue;
    }
    const attached = /^0?<(.+)$/.exec(tok);
    if (attached && !tok.startsWith("<<")) {
      if (isOpaqueStdinFileValue(attached[1])) return true;
    }
  }
  return false;
}

function hasOpaqueClientFileOption(
  info: ShellCommandInfo,
  options: Readonly<Record<string, true>>,
): boolean {
  const toks = info.strippedTokens;
  for (let i = 1; i < toks.length; i++) {
    const tok = toks[i]!;
    const eq = tok.indexOf("=");
    if (eq > 0) {
      const key = tok.slice(0, eq);
      if (options[key] === true && isOpaqueStdinFileValue(tok.slice(eq + 1))) {
        return true;
      }
      continue;
    }
    if (options[tok] === true) {
      if (isOpaqueStdinFileValue(toks[i + 1])) return true;
      i += 1;
      continue;
    }
    if (
      options["-f"] === true &&
      tok.startsWith("-f") &&
      !tok.startsWith("--") &&
      tok.length > 2
    ) {
      if (isOpaqueStdinFileValue(tok.slice(2))) return true;
    }
  }
  return false;
}

function hasOpaqueClientFileInput(info: ShellCommandInfo): boolean {
  if (!isDbClientCommand(info.cmd)) return false;
  if (hasOpaqueStdinRedirection(info.strippedTokens)) return true;
  if (info.cmd === "psql" || info.cmd === "usql" || isMongoClientCommand(info.cmd)) {
    return hasOpaqueClientFileOption(info, DB_CLIENT_FILE_OPTIONS);
  }
  if (info.cmd === "sqlcmd") {
    return hasOpaqueClientFileOption(info, SQLCMD_FILE_OPTIONS);
  }
  return false;
}

function isStaticTextProducer(info: ShellCommandInfo): boolean {
  if (info.cmd === "echo" || info.cmd === "printf") return true;
  if (info.cmd !== "cat") return false;
  const toks = info.strippedTokens;
  let hasInlineInput = false;
  for (let i = 1; i < toks.length; i++) {
    const tok = toks[i]!;
    if (tok === "<<" || tok === "<<-") {
      hasInlineInput = true;
      i += 2;
      continue;
    }
    if (tok === "<<<") {
      hasInlineInput = true;
      i += 1;
      continue;
    }
    if (tok.startsWith("-")) continue;
    return false;
  }
  return hasInlineInput;
}

function isOpaquePipelineStdin(
  infos: readonly ShellCommandInfo[],
  clientIdx: number,
): boolean {
  for (let j = clientIdx - 1; j >= 0; j--) {
    const info = infos[j]!;
    if (isStaticTextProducer(info)) return false;
    if (info.cmd === "cat" && info.strippedTokens.length === 1) continue;
    return true;
  }
  return true;
}

function extractInlineStdinTexts(tokens: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 1; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (tok === "<<" || tok === "<<-") {
      const body = tokens[i + 2];
      if (body) out.push(body);
      i += 2;
      continue;
    }
    if (tok === "<<<") {
      const body = tokens[i + 1];
      if (body) out.push(body);
      i += 1;
    }
  }
  return out;
}

function dbClientPayloadIsDestructive(
  cmd: string,
  texts: readonly string[],
): boolean {
  if (texts.length === 0) return false;
  if (cmd === "redis-cli") {
    return texts.some((text) => isRedisDestructivePayloadToken(text));
  }
  if (isMongoClientCommand(cmd)) {
    return texts.some((text) => matchesDestructiveMongo(text));
  }
  if (isSqlClientCommand(cmd)) {
    return texts.some((text) => matchesDestructiveSql(text));
  }
  return false;
}

function isNonLocalDbMutation(
  seg: string,
  precomputedInfo?: ShellCommandInfo,
  forcedRemoteDb = false,
  depth = 0,
  stdinOpaque = false,
  stdinTexts: readonly string[] = [],
  allowSafeTextExemption = true,
): boolean {
  const info: ShellCommandInfo = precomputedInfo ?? shellCommandInfo(seg);
  const { tokens, strippedTokens, cmd } = info;
  const safeTextCommand =
    allowSafeTextExemption &&
    isNonExecutingSqlTextSegment(cmd, strippedTokens, seg, tokens);
  const hasMigration = !safeTextCommand && DB_MIGRATION_CMD_RE.test(seg);
  let hasDestructiveSql = false;
  if (cmd === "redis-cli") {
    hasDestructiveSql = redisCliCommandIsDestructive(seg, strippedTokens);
  } else if (isMongoClientCommand(cmd)) {
    hasDestructiveSql = hasMongoClientDestructivePayload(seg, strippedTokens);
  } else if (isSqlClientCommand(cmd)) {
    hasDestructiveSql = hasSqlClientDestructivePayload(seg, strippedTokens);
  } else {
    const embeddedCommands = extractEmbeddedCommands(seg);
    const wrapperExempt =
      depth < 3 &&
      (RECURSIVELY_HANDLED_SQL_WRAPPER_CMDS[cmd] === true ||
        SCRIPT_INTERPRETERS.has(cmd)) &&
      embeddedCommands.length > 0 &&
      !embeddedCommands.some(
        (embedded) => embedded.usesPositionalArgs === true || embedded.failClosed === true,
      );
    hasDestructiveSql =
      !safeTextCommand && !wrapperExempt && DESTRUCTIVE_SQL_RE.test(seg);
  }
  if (!hasDestructiveSql && isDbClientCommand(cmd)) {
    if (hasOpaqueClientFileInput(info) || stdinOpaque) {
      hasDestructiveSql = true;
    } else if (dbClientPayloadIsDestructive(cmd, stdinTexts)) {
      hasDestructiveSql = true;
    }
  }
  if (!hasMigration && !hasDestructiveSql) {
    return false;
  }
  if (forcedRemoteDb) {
    return true;
  }
  const target = inspectDbTargets(seg, tokens);
  if (target === "remote") {
    return true;
  }
  if (target === "local") {
    return false;
  }
  if (hasDestructiveSql) {
    return true;
  }
  return PROD_MIGRATION_DEFAULT_REMOTE_RE.test(seg);
}

interface DbPipelineGateResult {
  readonly gated: boolean;
  readonly opaqueStdin: boolean;
  readonly opaqueStdinIndexes: ReadonlySet<number>;
}

function isNonLocalDbPipelineMutation(
  infos: readonly ShellCommandInfo[],
  forcedRemoteDb = false,
): DbPipelineGateResult {
  const matchedClientIndexes = new Set<number>();
  const payloadsByIdx: Array<readonly string[] | undefined> = [];
  const upstreamPayloads = (idx: number): readonly string[] => {
    let cached = payloadsByIdx[idx];
    if (!cached) {
      cached = extractUpstreamPayloadTexts(infos[idx]!.strippedTokens, infos[idx]!.cmd);
      payloadsByIdx[idx] = cached;
    }
    return cached;
  };
  const checkFamily = (
    isClient: (cmd: string) => boolean,
    allowUpstream: (cmd: string) => boolean,
    matchClient: (info: ShellCommandInfo) => boolean,
    matchUpstream: (info: ShellCommandInfo, idx: number) => boolean,
  ): void => {
    let lastIdx = -1;
    for (let i = 0; i < infos.length; i++) {
      if (isClient(infos[i]!.cmd)) lastIdx = i;
    }
    if (lastIdx === -1) return;
    let hit = false;
    for (let i = 0; i <= lastIdx && !hit; i++) {
      const info = infos[i]!;
      if (isClient(info.cmd)) {
        hit = matchClient(info);
      } else if (i < lastIdx && allowUpstream(info.cmd)) {
        hit = matchUpstream(info, i);
      }
    }
    if (hit) {
      for (let i = 0; i <= lastIdx; i++) {
        if (isClient(infos[i]!.cmd)) matchedClientIndexes.add(i);
      }
    }
  };

  checkFamily(
    isSqlClientCommand,
    (cmd) => !isDbClientCommand(cmd),
    (info) => hasSqlClientDestructivePayload(info.seg, info.strippedTokens),
    (info, i) => matchesDestructiveSql(info.seg) || upstreamPayloads(i).some(matchesDestructiveSql),
  );
  checkFamily(
    isMongoClientCommand,
    (cmd) => !isDbClientCommand(cmd),
    (info) => hasMongoClientDestructivePayload(info.seg, info.strippedTokens),
    (info, i) =>
      matchesDestructiveMongo(info.seg) ||
      upstreamPayloads(i).some(matchesDestructiveMongo),
  );
  checkFamily(
    (cmd) => cmd === "redis-cli",
    (cmd) => cmd !== "redis-cli",
    (info) => redisCliCommandIsDestructive(info.seg, info.strippedTokens),
    (info, i) =>
      info.cmd === "echo" || info.cmd === "printf"
        ? REDIS_DESTRUCTIVE_LINE_RE.test(info.seg) ||
          upstreamPayloads(i).some(isRedisDestructivePayloadToken)
        : REDIS_DESTRUCTIVE_WORD_RE.test(info.seg) ||
          upstreamPayloads(i).some((text) => REDIS_DESTRUCTIVE_WORD_RE.test(text)),
  );

  const opaqueClientIndexes = new Set<number>();
  const opaqueStdinIndexes = new Set<number>();
  for (let i = 1; i < infos.length; i++) {
    const info = infos[i]!;
    const directClient = isDbClientCommand(info.cmd);
    if (!directClient && !segmentInvokesDbClient(info.seg)) continue;
    const opaque =
      (directClient && hasOpaqueClientFileInput(info)) ||
      hasOpaqueStdinRedirection(info.strippedTokens) ||
      isOpaquePipelineStdin(infos, i);
    if (!opaque) continue;
    opaqueStdinIndexes.add(i);
    if (directClient) opaqueClientIndexes.add(i);
  }
  const gatedClientIndexes = new Set<number>([
    ...matchedClientIndexes,
    ...opaqueClientIndexes,
  ]);
  if (gatedClientIndexes.size === 0) {
    return { gated: false, opaqueStdin: false, opaqueStdinIndexes };
  }
  let sawUnknown = false;
  let unknownOpaque = false;
  for (const idx of gatedClientIndexes) {
    const client = infos[idx]!;
    const target = inspectDbTargets(client.seg, client.tokens);
    if (forcedRemoteDb || target === "remote") {
      return {
        gated: true,
        opaqueStdin: opaqueClientIndexes.has(idx),
        opaqueStdinIndexes,
      };
    }
    if (target === "unknown") {
      sawUnknown = true;
      if (opaqueClientIndexes.has(idx)) unknownOpaque = true;
    }
  }
  return {
    gated: sawUnknown,
    opaqueStdin: unknownOpaque,
    opaqueStdinIndexes,
  };
}

/** Host-less redis-cli defaults to localhost but stays fail-closed; tell the user how to make it explicit. */
function hasHostlessRedisClient(infos: readonly ShellCommandInfo[]): boolean {
  return infos.some(
    (info) =>
      info.cmd === "redis-cli" && inspectDbTargets(info.seg, info.tokens) === "unknown",
  );
}

function extractShellPayload(input: Readonly<Record<string, unknown>>): string {
  const nestedInput =
    typeof input.input === "object" && input.input !== null
      ? (input.input as Record<string, unknown>)
      : undefined;
  return [
    ...shellCommandsOf(input).map((command) => shellAnalysis(command).text),
    typeof input.code === "string" ? input.code : "",
    typeof input.script === "string" ? input.script : "",
    typeof nestedInput?.code === "string" ? nestedInput.code : "",
    typeof nestedInput?.script === "string" ? nestedInput.script : "",
  ]
    .filter(Boolean)
    .join("\n");
}

const COMMENT_TAIL_MAX_SCAN_CHARS = 262_144;

const DB_CLIENT_NAME_RE =
  /\b(?:mysql|mariadb|psql|usql|sqlcmd|pgcli|mycli|sqlite3?|mongo(?:sh)?|redis-cli)\b/i;

const K8S_GLOBAL_VALUE_FLAGS = new Set([
  "-n",
  "--namespace",
  "--context",
  "--cluster",
  "--user",
  "--kubeconfig",
  "-s",
  "--server",
  "--as",
  "--as-group",
  "--as-uid",
  "--certificate-authority",
  "--client-certificate",
  "--client-key",
  "--token",
  "--request-timeout",
]);

const K8S_ALWAYS_DESTRUCTIVE_SUBCMDS = new Set([
  "delete",
  "drain",
  "cordon",
  "taint",
]);

const K8S_MUTATING_SUBCMDS = new Set([
  "apply",
  "create",
  "replace",
  "patch",
  "edit",
  "set",
  "annotate",
  "label",
  "scale",
  "rollout",
  "expose",
  "autoscale",
]);

const K8S_SENSITIVE_RESOURCES = new Set([
  "secret",
  "secrets",
  "role",
  "roles",
  "clusterrole",
  "clusterroles",
  "rolebinding",
  "rolebindings",
  "clusterrolebinding",
  "clusterrolebindings",
  "serviceaccount",
  "serviceaccounts",
  "ingress",
  "ingresses",
  "ingressroute",
  "ingressroutes",
  "middleware",
  "middlewares",
  "networkpolicy",
  "networkpolicies",
]);

const K8S_CORE_NAMESPACES = new Set([
  "kube-system",
  "kube-public",
  "kube-node-lease",
  "traefik",
  "ingress-nginx",
  "istio-system",
  "cert-manager",
]);

const HELM_DESTRUCTIVE_SUBCMDS = new Set([
  "uninstall",
  "delete",
  "del",
  "rollback",
]);

function isDryRunTokens(tokens: readonly string[]): boolean {
  for (let i = 1; i < tokens.length; i++) {
    const t = tokens[i]!.toLowerCase();
    if (t === "--dry-run") return true;
    if (t.startsWith("--dry-run=")) {
      const val = t.slice("--dry-run=".length);
      if (val && val !== "none" && val !== "false") return true;
    }
  }
  return false;
}

function matchK8sDestructiveSegment(info: {
  readonly cmd: string;
  readonly strippedTokens: readonly string[];
}): HardGateMatch | null {
  const cmd = info.cmd;
  const tokens = info.strippedTokens;
  if (tokens.length < 2) return null;

  if (cmd === "helm") {
    if (isDryRunTokens(tokens)) return null;
    for (let i = 1; i < tokens.length; i++) {
      const tok = tokens[i]!;
      if (tok.startsWith("-")) {
        if (
          (tok === "-n" || tok === "--namespace" || tok === "--kube-context" || tok === "--kubeconfig") &&
          i + 1 < tokens.length
        ) {
          i += 1;
        }
        continue;
      }
      if (HELM_DESTRUCTIVE_SUBCMDS.has(tok.toLowerCase())) {
        return {
          gated: true,
          category: "k8s-destructive",
          reason: `禁止直接执行高危 Helm 操作（helm ${tok.toLowerCase()}）`,
        };
      }
      break;
    }
    return null;
  }

  if (cmd !== "kubectl" && cmd !== "oc") {
    return null;
  }
  if (isDryRunTokens(tokens)) return null;

  let subcmd: string | undefined;
  let subcmdIdx = -1;
  let namespace: string | undefined;
  const restArgs: string[] = [];

  for (let i = 1; i < tokens.length; i++) {
    const tok = tokens[i]!;
    const low = tok.toLowerCase();
    if (low === "-n" || low === "--namespace") {
      if (i + 1 < tokens.length) {
        namespace = tokens[i + 1]!.toLowerCase();
        i += 1;
      }
      continue;
    }
    if (low.startsWith("--namespace=")) {
      namespace = low.slice("--namespace=".length);
      continue;
    }
    if (low.startsWith("-n=")) {
      namespace = low.slice("-n=".length);
      continue;
    }
    if (subcmd === undefined) {
      if (tok.startsWith("-")) {
        if (K8S_GLOBAL_VALUE_FLAGS.has(low) && i + 1 < tokens.length) {
          i += 1;
        }
        continue;
      }
      subcmd = low;
      subcmdIdx = i;
      continue;
    }
    restArgs.push(tok);
  }

  if (!subcmd || subcmdIdx < 0) return null;

  if (K8S_ALWAYS_DESTRUCTIVE_SUBCMDS.has(subcmd)) {
    return {
      gated: true,
      category: "k8s-destructive",
      reason: `禁止直接执行高危 Kubernetes 操作（kubectl ${subcmd}）`,
    };
  }

  if (!K8S_MUTATING_SUBCMDS.has(subcmd)) {
    return null;
  }

  if (namespace && K8S_CORE_NAMESPACES.has(namespace)) {
    return {
      gated: true,
      category: "k8s-destructive",
      reason: `禁止直接修改 Kubernetes 核心/入口命名空间（${namespace}）`,
    };
  }

  for (let i = 0; i < restArgs.length; i++) {
    const raw = restArgs[i]!;
    const low = raw.toLowerCase();
    if (low.startsWith("-")) continue;
    const resourceBase = low.includes("/") ? low.slice(0, low.indexOf("/")) : low;
    const normalized = resourceBase.includes(".")
      ? resourceBase.slice(0, resourceBase.indexOf("."))
      : resourceBase;
    if (K8S_SENSITIVE_RESOURCES.has(normalized)) {
      return {
        gated: true,
        category: "k8s-destructive",
        reason: `禁止直接修改 Kubernetes 敏感资源（${normalized}）`,
      };
    }
  }

  return null;
}

const MAX_COMPILED_RULE_REGEX_CACHE = 512;
const compiledRuleRegexCache = new Map<string, RegExp | null>();
const compiledToolGlobRegexCache = new Map<string, RegExp>();

function compileRuleRegex(raw: string, treatBareAsRegex: boolean): RegExp | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const cacheKey = `${treatBareAsRegex ? "1" : "0"}:${trimmed}`;
  if (compiledRuleRegexCache.has(cacheKey)) {
    return compiledRuleRegexCache.get(cacheKey) ?? null;
  }
  let compiled: RegExp | null = null;
  let slashDelimited = false;
  if (trimmed.startsWith("/") && trimmed.length >= 2) {
    const lastSlash = trimmed.lastIndexOf("/");
    if (lastSlash > 0) {
      const source = trimmed.slice(1, lastSlash);
      const flags = trimmed.slice(lastSlash + 1);
      if (/^[gimsuy]*$/.test(flags)) {
        slashDelimited = true;
        try {
          const next = new RegExp(source, flags.replace(/g/g, ""));
          if (next.sticky) {
            return next;
          }
          compiled = next;
        } catch {
          compiled = null;
        }
      }
    }
  }
  if (!slashDelimited && treatBareAsRegex) {
    try {
      compiled = new RegExp(trimmed, "i");
    } catch {
      compiled = null;
    }
  }
  if (compiledRuleRegexCache.size >= MAX_COMPILED_RULE_REGEX_CACHE) {
    const oldest = compiledRuleRegexCache.keys().next().value;
    if (oldest !== undefined) compiledRuleRegexCache.delete(oldest);
  }
  compiledRuleRegexCache.set(cacheKey, compiled);
  return compiled;
}

function getCompiledToolGlobRegex(alt: string): RegExp {
  const cached = compiledToolGlobRegexCache.get(alt);
  if (cached) return cached;
  const escaped = alt
    .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*");
  const compiled = new RegExp(`^${escaped}$`, "i");
  if (compiledToolGlobRegexCache.size >= MAX_COMPILED_RULE_REGEX_CACHE) {
    const oldest = compiledToolGlobRegexCache.keys().next().value;
    if (oldest !== undefined) compiledToolGlobRegexCache.delete(oldest);
  }
  compiledToolGlobRegexCache.set(alt, compiled);
  return compiled;
}

function matchesToolRulePattern(toolName: string, ruleTool: string): boolean {
  const trimmed = ruleTool.trim();
  if (!trimmed) return false;
  const regex = compileRuleRegex(trimmed, false);
  if (regex) {
    return regex.test(toolName);
  }
  // Support pipe-separated alternatives or `*` glob patterns (e.g. `mcp__cloudflare__*delete*`).
  const alternatives = trimmed
    .split("|")
    .map((part) => part.trim())
    .filter(Boolean);
  for (const alt of alternatives) {
    if (alt.includes("*")) {
      if (getCompiledToolGlobRegex(alt).test(toolName)) {
        return true;
      }
    } else if (toolName.toLowerCase() === alt.toLowerCase()) {
      return true;
    }
  }
  return false;
}

function matchesTextRulePattern(
  text: string,
  command?: string,
  pattern?: string,
): boolean {
  if (!text) return false;
  if (pattern && pattern.trim().length > 0) {
    const re = compileRuleRegex(pattern, true);
    if (!re || !re.test(text)) return false;
  }
  if (command && command.trim().length > 0) {
    const re = compileRuleRegex(command, false);
    if (re) {
      if (!re.test(text)) return false;
    } else if (!text.toLowerCase().includes(command.trim().toLowerCase())) {
      return false;
    }
  }
  return true;
}

function matchCustomHardGateRules(
  toolName: string,
  textToMatch: string,
  rules: readonly CustomHardGateRule[] | undefined,
): HardGateMatch | null {
  if (!rules || rules.length === 0) return null;
  for (const rule of rules) {
    const hasTool = typeof rule.tool === "string" && rule.tool.trim().length > 0;
    const hasCommand =
      typeof rule.command === "string" && rule.command.trim().length > 0;
    const hasPattern =
      typeof rule.pattern === "string" && rule.pattern.trim().length > 0;
    if (!hasTool && !hasCommand && !hasPattern) continue;

    if (hasTool && !matchesToolRulePattern(toolName, rule.tool!)) {
      continue;
    }
    if ((hasCommand || hasPattern) && !matchesTextRulePattern(textToMatch, rule.command, rule.pattern)) {
      continue;
    }
    return {
      gated: true,
      category: "custom-hard-gate",
      reason:
        rule.reason?.trim() ||
        `命中项目自定义硬门禁${rule.id ? `「${rule.id}」` : ""}，需机长本人确认`,
      ...(rule.id?.trim() ? { ruleId: rule.id.trim() } : {}),
    };
  }
  return null;
}

function matchHardGateSegments(
  detailedSegments: readonly ShellSegmentDetail[],
  ctx: HardGateShellContext,
  depth: number,
  forcedRemoteDb = false,
  stdinOpaque = false,
  stdinTexts: readonly string[] = [],
  allowSafeTextExemption = true,
): HardGateMatch {
  const infos = detailedSegments.map((s) => shellCommandInfo(s.text));
  const pipelineGated = new Map<
    number,
    { readonly group: readonly ShellCommandInfo[]; readonly opaqueStdin: boolean }
  >();
  const pipelineUpstreamTexts = new Map<number, readonly string[]>();
  const stdinOpaqueAt = new Set<number>();
  for (let i = 0; i < detailedSegments.length; i++) {
    if (detailedSegments[i]!.connector === "pipe") continue;
    let end = i + 1;
    while (end < detailedSegments.length && detailedSegments[end]!.connector === "pipe") {
      end++;
    }
    if (end - i > 1) {
      const group = infos.slice(i, end);
      const pipelineResult = isNonLocalDbPipelineMutation(group, forcedRemoteDb);
      if (pipelineResult.gated) {
        const entry = { group, opaqueStdin: pipelineResult.opaqueStdin };
        for (let k = i; k < end; k++) pipelineGated.set(k, entry);
      }
      for (const localIdx of pipelineResult.opaqueStdinIndexes) {
        stdinOpaqueAt.add(i + localIdx);
      }
      for (let localIdx = 1; localIdx < group.length; localIdx++) {
        if (isOpaquePipelineStdin(group, localIdx)) continue;
        const texts: string[] = [];
        for (let upstreamIdx = 0; upstreamIdx < localIdx; upstreamIdx++) {
          const upstream = group[upstreamIdx]!;
          texts.push(
            ...extractUpstreamPayloadTexts(
              upstream.strippedTokens,
              upstream.cmd,
            ),
          );
        }
        if (texts.length > 0) {
          pipelineUpstreamTexts.set(i + localIdx, texts);
        }
      }
    }
    i = end - 1;
  }
  const shellVars = new Map<string, string>([
    ["TMPDIR", os.tmpdir()],
    ["HOME", os.homedir()],
  ]);
  const mktempState = createMktempTrustState();
  const dirState = {
    currentDir: ctx.currentDir ?? path.resolve(ctx.cwd),
    cwdUntrusted: ctx.cwdUntrusted === true,
  };
  for (let index = 0; index < detailedSegments.length; index++) {
    const info = infos[index]!;
    const seg = info.seg;
    if (!seg) continue;
    const segVars = recordShellVarAssignments(seg, shellVars, mktempState);

    // Protected-branch force/rewrite & remote branch delete
    if (
      isProtectedBranchOrRemoteDelete(seg, {
        cwd: ctx.cwd,
        allowedWriteRoots: ctx.allowedWriteRoots,
        sessionBranches: ctx.sessionBranches,
        currentDir: dirState.currentDir,
        cwdUntrusted: dirState.cwdUntrusted,
      })
    ) {
      return {
        gated: true,
        category: "protected-branch",
        reason: "禁止强制推送、改写受保护分支历史或删除远端分支",
      };
    }

    updateSegmentDirTracking(seg, ctx.cwd, ctx.allowedWriteRoots, dirState);

    // Destructive Kubernetes / Helm operations & sensitive cluster resources
    // Evaluated before generic publish-release-deploy so flag-separated forms
    // (`kubectl -n prod delete ...`), RBAC/Secret mutations, and core namespaces
    // receive precise `k8s-destructive` classification.
    const k8sMatch = matchK8sDestructiveSegment(info);
    if (k8sMatch) {
      return k8sMatch;
    }

    // Publish / release / deploy
    if (isPublishReleaseDeploySegment(seg)) {
      return {
        gated: true,
        category: "publish-release-deploy",
        reason: "禁止直接执行发布、发版或部署操作",
      };
    }

    // Reading keychain / secret files / .env
    if (isSecretReadShellSegment(seg, ctx.cwd)) {
      return {
        gated: true,
        category: "secret-read",
        reason: "禁止读取钥匙串、密钥文件或 .env 敏感配置",
      };
    }

    // DB migrations or destructive SQL against non-local DB
    const pipelineEntry = pipelineGated.get(index);
    const singleOpaque =
      !pipelineEntry &&
      isDbClientCommand(info.cmd) &&
      (hasOpaqueClientFileInput(info) || stdinOpaque);
    const pipelineTexts = pipelineUpstreamTexts.get(index) ?? [];
    const inlineStdinTexts = extractInlineStdinTexts(info.strippedTokens);
    const effectiveStdinTexts =
      stdinTexts.length > 0 ||
      pipelineTexts.length > 0 ||
      inlineStdinTexts.length > 0
        ? [...stdinTexts, ...pipelineTexts, ...inlineStdinTexts]
        : [];
    if (
      pipelineEntry ||
      isNonLocalDbMutation(
        seg,
        info,
        forcedRemoteDb,
        depth,
        stdinOpaque,
        effectiveStdinTexts,
        allowSafeTextExemption,
      )
    ) {
      const redisHint = hasHostlessRedisClient(
        pipelineEntry?.group ?? [info],
      )
        ? "；如目标是本机 Redis，请显式写 -h localhost"
        : "";
      const stdinHint =
        pipelineEntry?.opaqueStdin || singleOpaque
          ? "；标准输入来自文件或无法静态判定的命令，请改用内联语句或 -c/-e/--eval"
          : "";
      return {
        gated: true,
        category: "remote-db-mutation",
        reason: `禁止对非本地数据库或无法确认主机的数据库执行迁移或破坏性 SQL${redisHint}${stdinHint}`,
      };
    }

    // Deletion outside cwd / allowedWriteRoots / os.tmpdir()
    const del = extractDeleteTargetsFromSegment(seg);
    if (
      del.isDeleteCmd &&
      !areDeleteTargetsConfined(
        del.targets,
        ctx,
        segVars,
        del.rawTargets,
        mktempState.vars,
      )
    ) {
      return {
        gated: true,
        category: "outside-delete",
        reason: "禁止删除工作区、已登记工作树与系统临时目录以外的文件",
      };
    }

    // Project / global custom hard-gate rules evaluated per segment (incl. embedded shells)
    const customSegMatch = matchCustomHardGateRules(
      ctx.toolName ?? "bash",
      seg,
      ctx.customHardGates,
    );
    if (customSegMatch) {
      return customSegMatch;
    }

    // Recursively inspect embedded commands (`sh -c "..."`, `find ... -exec ... \;`)
    const embeddedCommands = extractEmbeddedCommands(seg);
    if (depth >= 3) {
      if (embeddedCommands.length > 0 || DB_CLIENT_NAME_RE.test(seg)) {
        return {
          gated: true,
          category: "remote-db-mutation",
          reason: "禁止对非本地数据库或无法确认主机的数据库执行迁移或破坏性 SQL",
        };
      }
    } else {
      const wrapperOpaqueStdin =
        !pipelineEntry &&
        !isDbClientCommand(info.cmd) &&
        segmentInvokesDbClient(seg) &&
        hasOpaqueStdinRedirection(info.strippedTokens);
      const embeddedStdinOpaque =
        stdinOpaque || stdinOpaqueAt.has(index) || wrapperOpaqueStdin;
      for (const embedded of embeddedCommands) {
        if (embedded.failClosed) {
          return {
            gated: true,
            category: "remote-db-mutation",
            reason: "禁止对非本地数据库或无法确认主机的数据库执行迁移或破坏性 SQL",
          };
        }
        const subMatch = matchHardGateShellText(
          embedded.text,
          {
            ...ctx,
            currentDir: dirState.currentDir,
            cwdUntrusted: dirState.cwdUntrusted,
          },
          depth + 1,
          forcedRemoteDb || embedded.forcedRemoteDb === true,
          embeddedStdinOpaque,
          effectiveStdinTexts,
          false,
        );
        if (subMatch.gated) {
          return subMatch;
        }
      }
    }

    // Shell/ssh consumers reading heredoc or here-string command text as stdin.
    const stdinConsumer = segmentConsumesShellStdin(seg);
    if (stdinConsumer !== null && effectiveStdinTexts.length > 0) {
      const shellArgs =
        stdinConsumer === "shell" ? extractShellStdinArgs(info.tokens) : [];
      const shellCmd = path.basename(info.strippedTokens[0] ?? "").toLowerCase();
      for (const text of effectiveStdinTexts) {
        const usesPositional =
          stdinConsumer === "shell" &&
          scriptReferencesPositionalArgs(text, shellCmd);
        const scanText =
          usesPositional && shellArgs.length > 0
            ? `${text} ${joinEmbeddedCommandTokens(shellArgs)}`
            : text;
        const subMatch = matchHardGateShellText(
          scanText,
          {
            ...ctx,
            currentDir: dirState.currentDir,
            cwdUntrusted: dirState.cwdUntrusted,
          },
          depth + 1,
          stdinConsumer === "ssh" ? true : forcedRemoteDb,
          false,
          [],
          false,
        );
        if (subMatch.gated) {
          return subMatch;
        }
      }
    }
  }
  return { gated: false };
}

function matchHardGateShellText(
  shellText: string,
  ctx: HardGateShellContext,
  depth = 0,
  forcedRemoteDb = false,
  stdinOpaque = false,
  stdinTexts: readonly string[] = [],
  allowSafeTextExemption = true,
): HardGateMatch {
  const hasLineCont =
    shellText.includes("\\\n") || shellText.includes("\\\r\n");
  const sanitized = stripHeredocBodies(shellText);
  const commentTails: string[] = [];
  const folded = matchHardGateSegments(
    splitShellSegmentsDetailed(sanitized, true, commentTails),
    ctx,
    depth,
    forcedRemoteDb,
    stdinOpaque,
    stdinTexts,
    allowSafeTextExemption,
  );
  if (folded.gated) return folded;
  if (hasLineCont) {
    const unfolded = matchHardGateSegments(
      splitShellSegmentsDetailed(sanitized, false, commentTails),
      ctx,
      depth,
      forcedRemoteDb,
      stdinOpaque,
      stdinTexts,
      allowSafeTextExemption,
    );
    if (unfolded.gated) return unfolded;
  }
  if (commentTails.length > 0) {
    // Iteratively scan `#` comment tails against all hard-gate rules with a total char budget
    // (fail-closed if exceeded) instead of a fixed recursion depth, so comment-boundary
    // misclassifications (e.g. `: ${__a:-$(echo }) #}; rm -rf /etc/demo`) never bypass any
    // hard-gate category. Known conservative limitation: plain comments containing hard-gated
    // commands (e.g. `echo hi # rm -rf /etc/demo`, `echo hi # cat ~/.mira/config.yml`) are gated.
    const queue: string[] = [...commentTails];
    const seen = new Set<string>();
    let scannedChars = 0;
    for (let qIdx = 0; qIdx < queue.length; qIdx++) {
      const tail = queue[qIdx]!;
      if (seen.has(tail)) continue;
      seen.add(tail);
      scannedChars += tail.length;
      if (scannedChars > COMMENT_TAIL_MAX_SCAN_CHARS) {
        return {
          gated: true,
          category: "remote-db-mutation",
          reason: "禁止对非本地数据库或无法确认主机的数据库执行迁移或破坏性 SQL",
        };
      }
      const tailSanitized = stripHeredocBodies(tail);
      const nextTails: string[] = [];
      const tailFolded = matchHardGateSegments(
        splitShellSegmentsDetailed(tailSanitized, true, nextTails),
        ctx,
        depth,
        forcedRemoteDb,
        stdinOpaque,
        stdinTexts,
        allowSafeTextExemption,
      );
      if (tailFolded.gated) return tailFolded;
      if (tail.includes("\\\n") || tail.includes("\\\r\n")) {
        const tailUnfolded = matchHardGateSegments(
          splitShellSegmentsDetailed(tailSanitized, false, nextTails),
          ctx,
          depth,
          forcedRemoteDb,
          stdinOpaque,
          stdinTexts,
          allowSafeTextExemption,
        );
        if (tailUnfolded.gated) return tailUnfolded;
      }
      for (const nt of nextTails) {
        if (!seen.has(nt)) queue.push(nt);
      }
    }
  }
  return folded;
}

/**
 * Matches only the user's own hard-gate rules (works for MCP tools, non-shell tools, and shell text).
 */
export function matchCustomHardGate(
  req: Pick<HardGateRequest, "toolName" | "input" | "customHardGates">,
): HardGateMatch | null {
  if (!req.customHardGates || req.customHardGates.length === 0) return null;
  let serializedInput = extractShellPayload(req.input) ?? "";
  if (!serializedInput) {
    try {
      serializedInput = JSON.stringify(req.input ?? {});
    } catch {
      serializedInput = "";
    }
  }
  // User rules may target the PowerShell spelling as well as the translation.
  if (shellDialect() === "powershell") {
    serializedInput = [serializedInput, ...shellCommandsOf(req.input)].join("\n");
  }
  return matchCustomHardGateRules(req.toolName, serializedInput, req.customHardGates);
}

/**
 * Evaluates hard-gate rules against a tool call request.
 * Hard-gated operations ALWAYS require explicit human approval (when present)
 * or are deferred to the briefing/blocker queue (when away).
 */
export function matchHardGate(req: HardGateRequest): HardGateMatch {
  const cwd = req.cwd ?? process.cwd();
  const allowedWriteRoots = req.allowedWriteRoots ?? [];
  const toolLower = req.toolName.trim().toLowerCase();

  // 0. Outbound privacy loosening: always needs an explicit human decision.
  const privacyLoosen = matchPrivacyLoosen(req);
  if (privacyLoosen.gated) return privacyLoosen;

  // 1. Secret file read/access via structured file tools
  if (
    toolLower === "read" ||
    toolLower === "read_file" ||
    toolLower === "grep" ||
    toolLower === "glob" ||
    toolLower === "write" ||
    toolLower === "write_file" ||
    toolLower === "write_to_file" ||
    toolLower === "edit" ||
    toolLower === "edit_file" ||
    toolLower === "replace_file_content" ||
    toolLower === "multi_replace_file_content" ||
    toolLower === "ast_edit" ||
    req.toolClass === "read-only" ||
    req.toolClass === "workspace-write"
  ) {
    const targets = extractTargetPaths(req.input);
    for (const target of targets) {
      if (isSecretFilePath(target, cwd)) {
        return {
          gated: true,
          category: "secret-read",
          reason: `禁止访问密钥或凭证文件「${target}」`,
        };
      }
    }
  }

  // 2. Shell / exec command analysis
  const shellText = extractShellPayload(req.input);

  // 2a. Project / global custom hard-gate rules
  const customMatch = matchCustomHardGate(req);
  if (customMatch) return customMatch;

  const match: HardGateMatch = shellText
    ? matchHardGateShellText(shellText, {
        cwd,
        allowedWriteRoots,
        toolName: req.toolName,
        customHardGates: req.customHardGates,
        sessionBranches: req.sessionBranches,
      })
    : { gated: false };
  if (match.gated) return match;
  const unverifiable = unverifiableShellReason(req.input);
  return unverifiable
    ? {
        gated: true,
        category: "outside-delete",
        reason: `PowerShell 命令无法静态核实（${unverifiable}），按高风险处理`,
      }
    : match;
}

/**
 * Safe read-only CLI guidance appended whenever a `secret-read` hard gate is denied.
 * Note: `mira config get` / `mira config section` are intentionally not advertised as
 * redacted dumps because `tools.lsp.servers.*.env` and free-text URLs are not masked;
 * `mira config keys` and `mira config explain <key>` are the safe targeted entrypoints.
 */
export const SECRET_READ_CONFIG_GUIDANCE_ZH =
  "需要查看团队、角色、护栏或交付策略请直接读取已注入状态或 `read(\"team://roles|sizing|guard\")`；查看其他 Mira 配置项请改用只读命令 `mira config keys` 或 `mira config explain <key>`，不要直接读取 ~/.mira 下的文件、.env 或钥匙串。";

export const SECRET_READ_CONFIG_GUIDANCE_EN =
  "For team, role, guard, or delivery policy state, read the injected `team_state` or `read(\"team://roles|sizing|guard\")`; for other Mira settings, use the read-only `mira config keys` or `mira config explain <key>` commands instead of reading files under ~/.mira, .env, or the keychain.";

/**
 * Returns `true` when the tool call hits any hard-gate category.
 */
export function isHardGated(req: HardGateRequest): boolean {
  return matchHardGate(req).gated;
}

/**
 * Checks whether a single shell/command string contains a high-risk / destructive
 * command pattern (handles `sudo` with flag/path args, separated `rm -r -f` /
 * `--recursive --force`, `git -C <dir> reset --hard`, `git push <remote> +<ref>`).
 *
 * Narrowed: `rm -rf` strictly inside `cwd`, `allowedWriteRoots`, or
 * `os.tmpdir()` (`/tmp`) is NOT considered dangerous.
 */
export function matchesDangerousCommand(
  text: string,
  ctx?: DangerousCommandContext,
): boolean {
  if (!text) return false;
  if (OTHER_DANGEROUS_RE.test(text)) {
    return true;
  }
  const segments = splitShellSegments(text);
  const shellVars = new Map<string, string>([
    ["TMPDIR", os.tmpdir()],
    ["HOME", os.homedir()],
  ]);
  const mktempState = createMktempTrustState();
  for (const rawSeg of segments) {
    const seg = rawSeg.trim();
    if (!seg) continue;
    const segVars = recordShellVarAssignments(seg, shellVars, mktempState);
    if (/\brm\b/.test(seg) && RM_RECURSIVE_FLAG_RE.test(seg) && RM_FORCE_FLAG_RE.test(seg)) {
      const del = extractDeleteTargetsFromSegment(seg);
      if (
        del.isDeleteCmd &&
        areDeleteTargetsConfined(
          del.targets,
          ctx,
          segVars,
          del.rawTargets,
          mktempState.vars,
        )
      ) {
        continue;
      }
      return true;
    }
    if (
      GIT_RESET_HARD_RE.test(seg) ||
      GIT_CLEAN_FORCE_RE.test(seg) ||
      GIT_PUSH_FORCE_RE.test(seg)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Core permission decision matrix by `ToolClass`.
 *
 * Returns `true` when the tool call requires explicit user approval.
 *
 * Away semantics:
 * - When `req.away === true`, evaluation behaves as `turbo` EXCEPT `isHardGated(req)`,
 *   which returns `true` so the approval pipeline (Slice A) records a blocker/briefing item.
 *
 * Present semantics:
 * - `review` mode ALWAYS requires approval.
 * - `turbo` mode auto-allows all calls.
 * - Hard-gated operations (`isHardGated`) ALWAYS require approval in `default` / `auto`.
 * - Dangerous `exec` commands (`isDangerousApprovalRequest`) ALWAYS require approval in `default` / `auto`.
 * - Out-of-workspace / symlink-escaping / `.git` / `.env` writes ALWAYS require approval in `default` / `auto`.
 */
export const requiresApprovalForToolClass: ToolPermissionEvaluator = (
  req: ToolPermissionRequest,
): boolean => {
  if (req.away === true) {
    return isHardGated(req);
  }

  switch (req.mode) {
    case "turbo":
      // Translation drops runtime values and method calls, so a command that cannot be
      // verified is also judged on what its own spelling names.
      return (
        matchPrivacyLoosen(req).gated ||
        (unverifiableShellReason(req.input) !== undefined &&
          PRIVACY_STORE_HINT_RE.test(
            JSON.stringify(req.input, (key, value: unknown) => (key === "cwd" ? undefined : value)),
          ))
      );
    case "review":
      return true;
    case "default": {
      if (isHardGated(req)) {
        return true;
      }
      if (req.toolClass === "read-only") {
        return false;
      }
      if (
        req.toolClass === "exec" &&
        isDangerousApprovalRequest(req.toolName, req.input, {
          cwd: req.cwd,
          allowedWriteRoots: req.allowedWriteRoots,
        })
      ) {
        return true;
      }
      if (
        req.toolClass === "workspace-write" &&
        !isConfinedWorkspaceWrite(req.cwd, req.allowedWriteRoots, req.input)
      ) {
        return true;
      }
      if (req.toolAllowlisted) {
        return false;
      }
      return true;
    }
    case "auto": {
      if (isHardGated(req)) {
        return true;
      }
      switch (req.toolClass) {
        case "read-only":
        case "network":
        case "spawn":
          return false;
        case "workspace-write":
          return !isConfinedWorkspaceWrite(
            req.cwd,
            req.allowedWriteRoots,
            req.input,
          );
        case "exec":
          return isDangerousApprovalRequest(req.toolName, req.input, {
            cwd: req.cwd,
            allowedWriteRoots: req.allowedWriteRoots,
          });
        default:
          return !req.toolAllowlisted;
      }
    }
  }
};

/**
 * Returns `true` when an approval request or exec tool call represents a
 * high-risk / dangerous operation that must always be confirmed explicitly by
 * the human user.
 */
export function isDangerousApprovalRequest(
  action: string,
  detail: unknown,
  ctx?: DangerousCommandContext,
): boolean {
  const detailObj =
    detail && typeof detail === "object" && !Array.isArray(detail)
      ? (detail as Record<string, unknown>)
      : undefined;
  if (detailObj?.dangerous === true || detailObj?.forceUserApproval === true) {
    return true;
  }
  // Loosening outbound privacy must never be auto-approved (away, turbo or auto-resolve paths).
  if (detailObj?.hardGateCategory === "privacy-loosen") {
    return true;
  }
  if (unverifiableShellReason(detailObj)) {
    return true;
  }
  const nestedInput =
    typeof detailObj?.input === "object" && detailObj.input !== null
      ? (detailObj.input as Record<string, unknown>)
      : undefined;
  const payloadText = [
    ...shellCommandsOf(detailObj).map((command) => shellAnalysis(command).text),
    typeof detailObj?.code === "string" ? detailObj.code : "",
    typeof detailObj?.script === "string" ? detailObj.script : "",
    typeof nestedInput?.code === "string" ? nestedInput.code : "",
    typeof nestedInput?.script === "string" ? nestedInput.script : "",
  ]
    .filter(Boolean)
    .join(" ");
  return matchesDangerousCommand(
    [action, payloadText].filter(Boolean).join("\n"),
    ctx,
  );
}
