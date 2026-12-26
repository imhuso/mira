export interface ShellCommandSegment {
  readonly text: string;
  readonly separator: "&&" | "||" | ";" | "|" | "\n" | "";
}

/**
 * Splits a shell command string at top-level control operators while respecting
 * quotes, backslash escapes, and line comments.
 */
export function splitShellCommandSegments(command: string): ShellCommandSegment[] {
  const segments: ShellCommandSegment[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;

  const flush = (separator: ShellCommandSegment["separator"]) => {
    const trimmed = current.trim();
    if (trimmed) {
      segments.push({ text: trimmed, separator });
    }
    current = "";
  };

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote === "'") {
      current += ch;
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      current += ch;
      if (ch === "\\" && i + 1 < command.length) {
        current += command[++i]!;
        continue;
      }
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === "\\" && i + 1 < command.length) {
      current += ch + command[++i]!;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "#") {
      const nl = command.indexOf("\n", i);
      if (nl === -1) break;
      flush("\n");
      i = nl;
      continue;
    }
    if (ch === "&" && command[i + 1] === "&") {
      flush("&&");
      i++;
      continue;
    }
    if (ch === "|" && command[i + 1] === "|") {
      flush("||");
      i++;
      continue;
    }
    if (ch === ";" || ch === "|" || ch === "\n") {
      flush(ch);
      continue;
    }
    current += ch;
  }
  flush("");
  return segments;
}

/**
 * Quote-aware shell word splitter for static command inspection.
 */
export function tokenizeShellSegment(segment: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let hasToken = false;
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!;
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      hasToken = true;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\" && i + 1 < segment.length) {
        current += segment[++i]!;
      } else if (ch === '"') {
        quote = null;
      } else {
        current += ch;
      }
      hasToken = true;
      continue;
    }
    if (ch === "\\" && i + 1 < segment.length) {
      current += segment[++i]!;
      hasToken = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = "";
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (hasToken) {
    tokens.push(current);
  }
  return tokens;
}

const NICE_VALUE_FLAGS = new Set(["-n", "--adjustment"]);
const ENV_VALUE_FLAGS = new Set(["-u", "--unset", "-C", "--chdir", "-S", "--split-string"]);
const SUDO_VALUE_FLAGS = new Set(["-u", "--user", "-g", "--group", "-C", "-p", "--prompt", "-h", "--host"]);

/**
 * Strips leading env assignments and transparent command wrappers, returning
 * the unwrapped tokens and whether an explicit `timeout`/`gtimeout` wrapper was seen.
 */
export function unwrapCommandTokens(rawTokens: string[]): {
  tokens: string[];
  hasTimeoutWrapper: boolean;
} {
  let idx = 0;
  let hasTimeoutWrapper = false;
  while (idx < rawTokens.length) {
    const tok = rawTokens[idx]!;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
      idx++;
      continue;
    }
    if (tok === "sudo" || tok === "env" || tok === "command" || tok === "nice") {
      const wrapper = tok;
      idx++;
      while (idx < rawTokens.length && rawTokens[idx]!.startsWith("-")) {
        const flag = rawTokens[idx]!;
        idx++;
        if (flag === "--") {
          break;
        }
        if (
          (wrapper === "nice" && NICE_VALUE_FLAGS.has(flag)) ||
          (wrapper === "env" && ENV_VALUE_FLAGS.has(flag)) ||
          (wrapper === "sudo" && SUDO_VALUE_FLAGS.has(flag))
        ) {
          if (idx < rawTokens.length) {
            idx++;
          }
        }
      }
      continue;
    }
    if (tok === "rtk") {
      idx++;
      continue;
    }
    if (tok === "timeout" || tok === "gtimeout") {
      hasTimeoutWrapper = true;
      idx++;
      while (idx < rawTokens.length && rawTokens[idx]!.startsWith("-")) {
        const flag = rawTokens[idx]!;
        idx++;
        if (
          (flag === "-k" ||
            flag === "--kill-after" ||
            flag === "-s" ||
            flag === "--signal") &&
          idx < rawTokens.length
        ) {
          idx++;
        }
      }
      // Skip duration argument (e.g. `5`, `30s`)
      if (idx < rawTokens.length) {
        idx++;
      }
      continue;
    }
    break;
  }
  return { tokens: rawTokens.slice(idx), hasTimeoutWrapper };
}
