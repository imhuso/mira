import os from "node:os";
import path from "node:path";

/** `git worktree add` options that consume the following token as their value. */
const WORKTREE_ADD_VALUE_FLAGS: Record<string, true> = {
  "-b": true,
  "-B": true,
  "--reason": true,
};
/** Global `git` options (before the subcommand) that consume the following token. */
const GIT_GLOBAL_VALUE_FLAGS: Record<string, true> = {
  "-c": true,
  "--git-dir": true,
  "--work-tree": true,
  "--namespace": true,
  "--exec-path": true,
  "--config-env": true,
};

const SEGMENT_OPERATORS = ["&&", "||", ";", "|", "\n", "(", ")"];

/**
 * Split a shell command into simple-command token lists. Handles single/double quotes,
 * backslash escapes, the `&&` / `||` / `;` / `|` / newline / subshell-paren separators,
 * and expands `$HOME`, `${HOME}` and a leading `~`. Anything fancier stays literal, which
 * at worst yields a path that matches no worktree (never a false ownership claim).
 */
function tokenizeShellSegments(command: string): string[][] {
  const home = os.homedir();
  const segments: string[][] = [];
  let tokens: string[] = [];
  let current = "";
  let inToken = false;
  let quote: "'" | '"' | undefined;
  const flushToken = (): void => {
    if (inToken) {
      tokens.push(current.startsWith("~/") || current === "~" ? home + current.slice(1) : current);
    }
    current = "";
    inToken = false;
  };
  const flushSegment = (): void => {
    flushToken();
    if (tokens.length > 0) segments.push(tokens);
    tokens = [];
  };
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote === "'") {
      if (ch === "'") quote = undefined;
      else current += ch;
      continue;
    }
    if (ch === "\\" && i + 1 < command.length) {
      current += command[++i];
      inToken = true;
      continue;
    }
    if (ch === "$") {
      const rest = command.slice(i);
      const m = /^\$(?:HOME\b|\{HOME\})/.exec(rest);
      if (m) {
        current += home;
        inToken = true;
        i += m[0].length - 1;
        continue;
      }
    }
    if (quote === '"') {
      if (ch === '"') quote = undefined;
      else current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }
    const op = SEGMENT_OPERATORS.find((o) => command.startsWith(o, i));
    if (op) {
      flushSegment();
      i += op.length - 1;
      continue;
    }
    if (ch === "&") {
      // Background `&` also ends a simple command.
      flushSegment();
      continue;
    }
    if (/\s/.test(ch)) {
      flushToken();
      continue;
    }
    current += ch;
    inToken = true;
  }
  flushSegment();
  return segments;
}

/**
 * Absolute paths of the worktrees a bash command creates via `git worktree add`, resolved the
 * way git would: against `-C <dir>` (cumulative) or the shell cwd, tracking `cd <dir>` between
 * chained commands. This is the command-level ownership evidence used when binding a lazily
 * created session worktree: only the session whose own command added a path may adopt it.
 */
export function extractGitWorktreeAddPaths(command: string, cwd: string): string[] {
  const out: string[] = [];
  let shellCwd = cwd;
  for (const tokens of tokenizeShellSegments(command)) {
    let i = 0;
    while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i]!)) i++;
    const head = tokens[i];
    if (head === "cd") {
      const target = tokens[i + 1];
      if (target && target !== "-") shellCwd = path.resolve(shellCwd, target);
      continue;
    }
    if (head !== "git") continue;
    i++;
    let gitDir = shellCwd;
    while (i < tokens.length && tokens[i]!.startsWith("-")) {
      const flag = tokens[i]!;
      if (flag === "-C") {
        const dir = tokens[i + 1];
        if (dir === undefined) break;
        gitDir = path.resolve(gitDir, dir);
        i += 2;
      } else if (GIT_GLOBAL_VALUE_FLAGS[flag]) {
        i += 2;
      } else {
        i++;
      }
    }
    if (tokens[i] !== "worktree" || tokens[i + 1] !== "add") continue;
    for (i += 2; i < tokens.length; i++) {
      const tok = tokens[i]!;
      if (tok === "--") {
        const target = tokens[i + 1];
        if (target) out.push(path.resolve(gitDir, target));
        break;
      }
      if (tok.startsWith("-")) {
        if (WORKTREE_ADD_VALUE_FLAGS[tok]) i++;
        continue;
      }
      out.push(path.resolve(gitDir, tok));
      break;
    }
  }
  return out;
}

/** The shell command text of a bash `tool.start` input (`command` for PI/OMP, `cmd` for others). */
export function bashCommandOf(input: unknown): { readonly command: string; readonly cwd?: string } | undefined {
  if (!input || typeof input !== "object") return undefined;
  const rec = input as Record<string, unknown>;
  const command =
    typeof rec.command === "string" ? rec.command : typeof rec.cmd === "string" ? rec.cmd : undefined;
  if (!command) return undefined;
  return typeof rec.cwd === "string" && rec.cwd.length > 0 ? { command, cwd: rec.cwd } : { command };
}

/**
 * Whether a worktree directory / branch names one of the session's Issue numbers: directory
 * `issue-<N>`, `issue-<N>-*` or `<N>-*`, or a branch whose last segment starts with `<N>-`,
 * `issue-<N>` or equals `<N>` (e.g. `fix/573-worktree-ownership`).
 */
export function worktreeMatchesIssue(dirBase: string, branch: string, issue: number): boolean {
  if (dirBase === `issue-${issue}` || dirBase.startsWith(`issue-${issue}-`) || dirBase.startsWith(`${issue}-`)) {
    return true;
  }
  const leaf = branch.slice(branch.lastIndexOf("/") + 1);
  return (
    leaf === String(issue) ||
    leaf.startsWith(`${issue}-`) ||
    leaf === `issue-${issue}` ||
    leaf.startsWith(`issue-${issue}-`)
  );
}
