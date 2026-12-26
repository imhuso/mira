import * as path from "node:path";
import {
  splitShellCommandSegments,
  tokenizeShellSegment,
  unwrapCommandTokens,
} from "./shell-segments.ts";

export interface HeavyTaskClassifyOptions {
  readonly patterns?: readonly string[];
  readonly exclude?: readonly string[];
  readonly onInvalidPattern?: (pattern: string, error: string) => void;
}

const BARE_REDIR_RE = /^(?:\d*(?:>>?|<>|<&|>&)|&>>?|<)$/;
const INLINE_REDIR_RE = /^(?:\d*>>?|&>>?|<).+/;

function stripRedirectionTokens(tokens: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (BARE_REDIR_RE.test(tok)) {
      // Skip the redirection target path if present.
      if (i + 1 < tokens.length) i++;
      continue;
    }
    if (INLINE_REDIR_RE.test(tok)) {
      continue;
    }
    out.push(tok);
  }
  return out;
}

const BUNX_VALUE_FLAGS = new Set(["-p", "--package", "--cwd", "--env-file"]);
const NPX_VALUE_FLAGS = new Set(["-p", "--package", "-c", "--call", "--cache", "--userconfig"]);
const CAFFEINATE_VALUE_FLAGS = new Set(["-t", "-w"]);
const JS_PM_VALUE_FLAGS = new Set([
  "--cwd",
  "--filter",
  "--filter-prod",
  "-F",
  "-C",
  "--dir",
  "--prefix",
  "--workspace",
  "-w",
  "--config",
  "--env-file",
  "--mode",
]);
const CARGO_VALUE_FLAGS = new Set([
  "--manifest-path",
  "--color",
  "-Z",
  "--config",
  "-C",
  "--target-dir",
]);

function skipJsPmLeadingFlags(
  cmd: string,
  args: readonly string[],
): string[] {
  let i = 0;
  while (i < args.length) {
    const tok = args[i]!;
    if (tok === "--") {
      i++;
      break;
    }
    if (cmd === "yarn" && tok === "workspace" && i + 1 < args.length) {
      i += 2;
      continue;
    }
    if (tok.startsWith("-")) {
      const eqIdx = tok.indexOf("=");
      const flag = eqIdx === -1 ? tok : tok.slice(0, eqIdx);
      i++;
      if (eqIdx === -1 && JS_PM_VALUE_FLAGS.has(flag) && i < args.length) {
        i++;
      }
      continue;
    }
    break;
  }
  return args.slice(i);
}

/**
 * Unwraps transparent execution wrappers (`env`, `nice`, `timeout`, `rtk`,
 * `nohup`, `time`, `exec`, `caffeinate`, `bunx`, `npx`, `bun x`,
 * `pnpm/yarn exec|dlx`, `npm exec`, `uv/poetry run`) to expose the underlying
 * command tokens for classification and pattern matching.
 */
export function unwrapHeavySegmentTokens(rawTokens: readonly string[]): string[] {
  let tokens = stripRedirectionTokens(rawTokens);

  for (let guard = 0; guard < 12 && tokens.length > 0; guard++) {
    const baseUnwrapped = unwrapCommandTokens(tokens).tokens;
    if (baseUnwrapped.length !== tokens.length) {
      tokens = baseUnwrapped;
      continue;
    }
    const first = tokens[0]!;
    const cmd = path.basename(first).toLowerCase();

    if (cmd === "nohup" || cmd === "time" || cmd === "exec") {
      let i = 1;
      while (i < tokens.length && tokens[i]!.startsWith("-")) {
        if (tokens[i] === "--") {
          i++;
          break;
        }
        i++;
      }
      tokens = tokens.slice(i);
      continue;
    }

    if (cmd === "caffeinate") {
      let i = 1;
      while (i < tokens.length && tokens[i]!.startsWith("-")) {
        const flag = tokens[i]!;
        i++;
        if (CAFFEINATE_VALUE_FLAGS.has(flag) && i < tokens.length) {
          i++;
        }
      }
      tokens = tokens.slice(i);
      continue;
    }

    if (cmd === "bunx" || cmd === "npx") {
      const valueFlags = cmd === "bunx" ? BUNX_VALUE_FLAGS : NPX_VALUE_FLAGS;
      let i = 1;
      while (i < tokens.length && tokens[i]!.startsWith("-")) {
        const flag = tokens[i]!;
        i++;
        if (flag === "--") break;
        const eqIdx = flag.indexOf("=");
        if (eqIdx === -1 && valueFlags.has(flag) && i < tokens.length) {
          i++;
        }
      }
      tokens = tokens.slice(i);
      continue;
    }

    if (cmd === "bun" || cmd === "npm" || cmd === "pnpm" || cmd === "yarn") {
      const afterFlags = skipJsPmLeadingFlags(cmd, tokens.slice(1));
      const sub = afterFlags[0]?.toLowerCase();
      if (
        (cmd === "bun" && sub === "x") ||
        ((cmd === "pnpm" || cmd === "yarn") && (sub === "exec" || sub === "dlx")) ||
        (cmd === "npm" && sub === "exec")
      ) {
        let rest = afterFlags.slice(1);
        let i = 0;
        while (i < rest.length && rest[i]!.startsWith("-")) {
          const flag = rest[i]!;
          i++;
          if (flag === "--") break;
          if ((flag === "-p" || flag === "--package") && i < rest.length) i++;
        }
        rest = rest.slice(i);
        if (rest.length > 0) {
          tokens = rest;
          continue;
        }
      }
    }

    if ((cmd === "uv" || cmd === "poetry") && tokens[1]?.toLowerCase() === "run") {
      let i = 2;
      while (i < tokens.length && tokens[i]!.startsWith("-")) {
        const flag = tokens[i]!;
        i++;
        if (flag === "--") break;
        if (
          (flag === "--with" ||
            flag === "--directory" ||
            flag === "--project" ||
            flag === "-p" ||
            flag === "--python") &&
          i < tokens.length
        ) {
          i++;
        }
      }
      if (i < tokens.length) {
        tokens = tokens.slice(i);
        continue;
      }
    }

    break;
  }

  return tokens;
}

const UNIVERSAL_HELP_VERSION_FLAGS = new Set([
  "-h",
  "--help",
  "--version",
  "-V",
  "-version",
]);

const UNIVERSAL_WATCH_FLAGS = new Set([
  "--watch",
  "--watchAll",
  "--watch-all",
]);

const UNIVERSAL_NO_WATCH_FLAGS = new Set([
  "--no-watch",
  "--no-watchAll",
  "--no-watch-all",
]);

const UNIVERSAL_SERVE_FLAGS = new Set([
  "--serve",
  "--hmr",
  "--hot",
]);

function isExplicitFalseValue(raw: string): boolean {
  const low = raw.trim().toLowerCase();
  return low === "false" || low === "0";
}

function hasWatchServeFlag(args: readonly string[]): boolean {
  let watch = false;
  let serve = false;
  for (const arg of args) {
    if (UNIVERSAL_NO_WATCH_FLAGS.has(arg)) {
      watch = false;
      continue;
    }
    if (UNIVERSAL_WATCH_FLAGS.has(arg)) {
      watch = true;
      continue;
    }
    if (UNIVERSAL_SERVE_FLAGS.has(arg)) {
      serve = true;
      continue;
    }
    const eqIdx = arg.indexOf("=");
    if (eqIdx > 0) {
      const flag = arg.slice(0, eqIdx);
      const val = arg.slice(eqIdx + 1);
      if (UNIVERSAL_WATCH_FLAGS.has(flag)) {
        watch = !isExplicitFalseValue(val);
        continue;
      }
      if (UNIVERSAL_SERVE_FLAGS.has(flag)) {
        serve = !isExplicitFalseValue(val);
        continue;
      }
    }
  }
  return watch || serve;
}

const NON_HEAVY_SCRIPT_SEGMENTS = new Set([
  "dev",
  "start",
  "serve",
  "watch",
  "preview",
  "storybook",
  "hmr",
  "hot",
  "help",
  "version",
  "clean",
  "format",
  "fmt",
]);

const HEAVY_SCRIPT_ROOTS = new Set([
  "test",
  "tests",
  "check",
  "checks",
  "build",
  "typecheck",
  "lint",
  "verify",
  "compile",
  "bundle",
  "vitest",
  "jest",
  "tsc",
  "playwright",
  "e2e",
  "unit",
  "integration",
]);

function argsBeforeDoubleDash(args: readonly string[]): string[] {
  const idx = args.indexOf("--");
  return idx === -1 ? [...args] : args.slice(0, idx);
}

function hasAnyFlag(args: readonly string[], flags: ReadonlySet<string>): boolean {
  for (const arg of args) {
    if (flags.has(arg)) return true;
    const eqIdx = arg.indexOf("=");
    if (eqIdx > 0 && flags.has(arg.slice(0, eqIdx))) {
      return true;
    }
  }
  return false;
}

function isHeavyJsScriptName(rawScript: string): boolean {
  const normalized = rawScript.trim().toLowerCase();
  if (!normalized) return false;
  if (
    normalized === "type-check" ||
    normalized === "type_check" ||
    normalized === "check-types" ||
    normalized === "check:types"
  ) {
    return true;
  }
  const parts = normalized.split(/[:\-_/]+/).filter(Boolean);
  if (parts.length === 0) return false;
  for (const part of parts) {
    if (NON_HEAVY_SCRIPT_SEGMENTS.has(part)) {
      return false;
    }
  }
  return HEAVY_SCRIPT_ROOTS.has(parts[0]!);
}

function isHeavyTauriArgs(args: readonly string[]): boolean {
  const filtered = args.filter((a) => a !== "--");
  if (hasAnyFlag(filtered, UNIVERSAL_HELP_VERSION_FLAGS)) return false;
  if (hasWatchServeFlag(filtered)) return false;
  const positionals = filtered.filter((a) => !a.startsWith("-"));
  if (positionals.length === 0) return false;
  const first = positionals[0]!.toLowerCase();
  if (first === "build") return true;
  if (
    (first === "android" || first === "ios") &&
    positionals[1]?.toLowerCase() === "build"
  ) {
    return true;
  }
  return false;
}

function isHeavyBuiltinTokens(
  tokens: readonly string[],
  compileRegexes: CompiledPatternList,
  depth: number,
): boolean {
  if (tokens.length === 0) return false;

  const rawCmd = tokens[0]!;
  const cmd = path.basename(rawCmd).toLowerCase();
  const args = tokens.slice(1);
  const preDashArgs = argsBeforeDoubleDash(args);

  // Recurse into explicit `sh -c "..."` / `bash -lc "..."` / `zsh -c "..."`.
  if (
    depth < 2 &&
    (cmd === "sh" || cmd === "bash" || cmd === "zsh" || cmd === "dash")
  ) {
    for (let i = 0; i < preDashArgs.length; i++) {
      const tok = preDashArgs[i]!;
      if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(tok) && i + 1 < preDashArgs.length) {
        return classifyHeavyCommandInternal(
          preDashArgs[i + 1]!,
          compileRegexes,
          depth + 1,
        );
      }
      if (!tok.startsWith("-")) break;
    }
    return false;
  }

  // Help / version queries and watch / serve modes are never heavy.
  if (hasAnyFlag(preDashArgs, UNIVERSAL_HELP_VERSION_FLAGS)) {
    return false;
  }
  if (hasWatchServeFlag(args)) {
    return false;
  }

  // 1. JS/TS package managers: bun / npm / pnpm / yarn
  if (cmd === "bun" || cmd === "npm" || cmd === "pnpm" || cmd === "yarn") {
    const rest = skipJsPmLeadingFlags(cmd, args);
    const sub = rest[0]?.toLowerCase();
    if (!sub) return false;
    const subArgs = rest.slice(1);
    if (hasAnyFlag(argsBeforeDoubleDash(subArgs), UNIVERSAL_HELP_VERSION_FLAGS)) {
      return false;
    }
    if (sub === "run" || sub === "run-script") {
      const scriptRest = skipJsPmLeadingFlags(cmd, subArgs);
      const script = scriptRest[0];
      if (!script) return false;
      const scriptArgs = scriptRest.slice(1);
      if (hasWatchServeFlag(scriptArgs)) return false;
      if (script.toLowerCase() === "tauri") {
        return isHeavyTauriArgs(scriptArgs);
      }
      return isHeavyJsScriptName(script);
    }
    if (sub === "tauri") {
      return isHeavyTauriArgs(subArgs);
    }
    if (cmd === "npm" && (sub === "t" || sub === "tst" || sub === "test" || sub === "build")) {
      return true;
    }
    if (cmd === "pnpm" && (sub === "t" || sub === "test")) {
      return true;
    }
    if (cmd === "bun" && (sub === "test" || sub === "build")) {
      return true;
    }
    return isHeavyJsScriptName(sub);
  }

  // 2. JS/TS direct tools: vitest, jest, tsc, playwright, tauri
  if (cmd === "vitest") {
    // Vitest only enters watch mode when stdin is a TTY; Mira's bash gives it a
    // pipe, so bare `vitest` / `bunx vitest foo.test.ts` runs once and is heavy.
    // Explicit watch subcommands (`vitest watch`, `vitest dev`) and `-w` stay non-heavy.
    const positionals: string[] = [];
    for (const arg of preDashArgs) {
      if (arg === "-w") {
        return false;
      }
      if (!arg.startsWith("-")) {
        positionals.push(arg.toLowerCase());
      }
    }
    const firstPos = positionals[0];
    if (firstPos === "watch" || firstPos === "dev") {
      return false;
    }
    return true;
  }

  if (cmd === "jest") {
    return true;
  }

  if (cmd === "tsc" || cmd === "vue-tsc" || cmd === "tsgo") {
    if (preDashArgs.includes("-w") || preDashArgs.includes("-v")) {
      return false;
    }
    return true;
  }

  if (cmd === "playwright") {
    const positionals = preDashArgs.filter((a) => !a.startsWith("-"));
    if (preDashArgs.includes("--ui")) return false;
    return positionals[0]?.toLowerCase() === "test";
  }

  if (cmd === "tauri") {
    return isHeavyTauriArgs(args);
  }

  // 3. Rust: cargo build/test/check/clippy (and cargo tauri build, cargo nextest run)
  if (cmd === "cargo") {
    let i = 0;
    while (i < preDashArgs.length) {
      const tok = preDashArgs[i]!;
      if (tok.startsWith("+")) {
        i++;
        continue;
      }
      if (tok.startsWith("-")) {
        const eqIdx = tok.indexOf("=");
        const flag = eqIdx === -1 ? tok : tok.slice(0, eqIdx);
        i++;
        if (eqIdx === -1 && CARGO_VALUE_FLAGS.has(flag) && i < preDashArgs.length) {
          i++;
        }
        continue;
      }
      break;
    }
    const sub = preDashArgs[i]?.toLowerCase();
    if (!sub) return false;
    if (sub === "tauri") {
      return isHeavyTauriArgs(args.slice(i + 1));
    }
    if (sub === "nextest") {
      return preDashArgs[i + 1]?.toLowerCase() === "run";
    }
    return (
      sub === "build" ||
      sub === "b" ||
      sub === "test" ||
      sub === "t" ||
      sub === "check" ||
      sub === "c" ||
      sub === "clippy" ||
      sub === "bench"
    );
  }

  // 4. Go: go build/test/vet
  if (cmd === "go") {
    const sub = preDashArgs[0]?.toLowerCase();
    return sub === "build" || sub === "test" || sub === "vet";
  }

  // 5. Java / JVM: mvn, mvnw, gradle, gradlew, and `path/to/mvn-slot`-style wrappers
  const baseNoExt = cmd.replace(/\.(?:sh|bash|cmd|bat)$/i, "");
  if (
    baseNoExt === "mvn" ||
    baseNoExt === "mvnw" ||
    /^mvnw?[-_].+$/.test(baseNoExt)
  ) {
    if (preDashArgs.includes("-v") || preDashArgs.length === 0) {
      return false;
    }
    return true;
  }

  if (
    baseNoExt === "gradle" ||
    baseNoExt === "gradlew" ||
    /^gradlew?[-_].+$/.test(baseNoExt)
  ) {
    if (
      preDashArgs.length === 0 ||
      preDashArgs.includes("-v") ||
      preDashArgs.includes("-t") ||
      preDashArgs.includes("--continuous") ||
      preDashArgs.includes("--stop") ||
      preDashArgs.includes("--status")
    ) {
      return false;
    }
    const tasks = preDashArgs.filter((a) => !a.startsWith("-"));
    if (
      tasks.length > 0 &&
      tasks.every((t) => {
        const low = t.toLowerCase();
        return (
          low === "help" ||
          low === "tasks" ||
          low === "projects" ||
          low === "properties"
        );
      })
    ) {
      return false;
    }
    return true;
  }

  // 6. Apple / Swift: xcodebuild, swift build/test
  if (cmd === "xcodebuild") {
    if (
      preDashArgs.some((a) => {
        const low = a.toLowerCase();
        return (
          low === "-version" ||
          low === "-help" ||
          low === "-usage" ||
          low === "-list" ||
          low === "-showsdks" ||
          low === "-showdestinations" ||
          low === "-showbuildsettings" ||
          low === "-license"
        );
      })
    ) {
      return false;
    }
    return true;
  }

  if (cmd === "swift") {
    const sub = preDashArgs[0]?.toLowerCase();
    return sub === "build" || sub === "test";
  }

  // 7. Make
  if (cmd === "make" || cmd === "gmake") {
    if (
      preDashArgs.some(
        (a) =>
          a === "-v" ||
          a === "-n" ||
          a === "--dry-run" ||
          a === "--just-print" ||
          a === "--recon" ||
          a === "-q" ||
          a === "--question",
      )
    ) {
      return false;
    }
    const targets: string[] = [];
    for (let i = 0; i < preDashArgs.length; i++) {
      const tok = preDashArgs[i]!;
      if (tok.startsWith("-")) {
        if ((tok === "-f" || tok === "-C" || tok === "-j" || tok === "-o" || tok === "-I") && i + 1 < preDashArgs.length) {
          i++;
        }
        continue;
      }
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) continue;
      targets.push(tok.toLowerCase());
    }
    if (
      targets.length > 0 &&
      targets.every((t) => NON_HEAVY_SCRIPT_SEGMENTS.has(t))
    ) {
      return false;
    }
    return true;
  }

  // 8. Python: pytest & python -m pytest
  if (cmd === "pytest" || cmd === "py.test") {
    if (preDashArgs.includes("--collect-only") || preDashArgs.includes("--co")) {
      return false;
    }
    return true;
  }

  if (/^python(?:\d+(?:\.\d+)*)?$/.test(cmd)) {
    for (let i = 0; i < preDashArgs.length; i++) {
      const tok = preDashArgs[i]!;
      if (tok === "-m" && i + 1 < preDashArgs.length) {
        const mod = preDashArgs[i + 1]!.toLowerCase();
        if (mod === "pytest") {
          const rest = preDashArgs.slice(i + 2);
          if (
            hasAnyFlag(rest, UNIVERSAL_HELP_VERSION_FLAGS) ||
            rest.includes("--collect-only") ||
            rest.includes("--co")
          ) {
            return false;
          }
          return true;
        }
        return false;
      }
      if (!tok.startsWith("-")) break;
    }
    return false;
  }

  return false;
}

interface CompiledPatternList {
  readonly patterns: readonly RegExp[];
  readonly exclude: readonly RegExp[];
}

function compilePatternSources(
  sources: readonly string[] | undefined,
  onInvalidPattern?: (pattern: string, error: string) => void,
): RegExp[] {
  if (!sources || sources.length === 0) return [];
  const compiled: RegExp[] = [];
  for (const raw of sources) {
    if (typeof raw !== "string" || raw.length === 0) continue;
    try {
      compiled.push(new RegExp(raw));
    } catch (err) {
      onInvalidPattern?.(
        raw,
        err instanceof Error ? err.message : String(err),
      );
    }
  }
  return compiled;
}

function classifyHeavyCommandInternal(
  command: string,
  compiled: CompiledPatternList,
  depth: number,
): boolean {
  const trimmed = command.trim();
  if (!trimmed) return false;

  for (const segment of splitShellCommandSegments(trimmed)) {
    const rawTokens = tokenizeShellSegment(segment.text);
    if (rawTokens.length === 0) continue;
    const tokens = unwrapHeavySegmentTokens(rawTokens);
    if (tokens.length === 0) continue;
    const normalized = tokens.join(" ");

    // Exclude wins over both user patterns and builtins for this segment.
    if (compiled.exclude.some((re) => re.test(normalized))) {
      continue;
    }
    if (compiled.patterns.some((re) => re.test(normalized))) {
      return true;
    }
    if (isHeavyBuiltinTokens(tokens, compiled, depth)) {
      return true;
    }
  }

  return false;
}

/**
 * Pure classification of whether a shell command should acquire a machine-wide
 * heavy-task slot. Unrecognized commands always return `false`.
 */
export function classifyHeavyCommand(
  command: string,
  options?: HeavyTaskClassifyOptions,
): boolean {
  const compiled: CompiledPatternList = {
    patterns: compilePatternSources(options?.patterns, options?.onInvalidPattern),
    exclude: compilePatternSources(options?.exclude, options?.onInvalidPattern),
  };
  return classifyHeavyCommandInternal(command, compiled, 0);
}
