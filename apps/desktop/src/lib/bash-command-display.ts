import type { TFunction } from "i18next";

/**
 * Turns a raw bash command line into a short, human-readable title for the tool card.
 * Recognizes `mira <domain> <action>` (mapped to Core command ids), common `gh` / `git`
 * invocations and `a && b ; c` chains. Anything unrecognized yields `null` so callers keep
 * the original command text.
 */

/** Minimal slice of a Core command registry entry (`commands.list`). */
export interface CommandIndexEntry {
  readonly description: string;
  readonly kind?: "command" | "query";
}

export type CommandIndex = ReadonlyMap<string, CommandIndexEntry>;

export interface ReadableCommand {
  /** Localized single-line title. */
  readonly title: string;
  /** True when every step only reads state; the card is visually de-emphasized. */
  readonly readOnly: boolean;
}

interface Segment {
  /** Segments with the same group merge into "title (N)". */
  readonly group: string;
  readonly base: string;
  readonly arg?: string;
  readonly argStyle?: "ref" | "dot";
  readonly readOnly: boolean;
}

/** Core commands with a dedicated i18n title (`stream.cmd.mira.<id with . → _>`); value = read-only. */
const MIRA_COMMANDS: Readonly<Record<string, boolean>> = {
  "privacy.status": true,
  "privacy.set": false,
  "privacy.kind.set": false,
  "privacy.provider.set": false,
  "privacy.list": true,
  "privacy.list.reveal": true,
  "privacy.list.add": false,
  "privacy.list.remove": false,
  "privacy.preview": true,
  "privacy.stats": true,
  "privacy.records": true,
  "privacy.record.reveal": true,
  "privacy.record.allow": false,
  "privacy.record.clear": false,
  "privacy.model.status": true,
  "privacy.model.set": false,
  "privacy.model.remove": false,
  "team.roles": true,
  "team.role.get": true,
  "team.role.save": false,
  "team.role.delete": false,
  "team.role.reorder": false,
  "team.profile.get": true,
  "team.profile.set": false,
  "team.profile.reset": false,
  "team.flows": true,
  "team.list": true,
  "team.get": true,
  "team.start": false,
  "team.advance": false,
  "team.abort": false,
  "team.gate.pass": false,
  "team.gate.block": false,
  "team.mode.get": true,
  "team.mode.set": false,
  "team.mode": true,
  "team.guard": true,
  "team.plan.get": true,
  "team.plan.set": false,
  "team.plan.clear": false,
  "team.batch.get": true,
  "team.contract.get": true,
  "team.timeline.get": true,
  "team.alerts.list": true,
  "team.sizing.suggest": true,
  "config.get": true,
  "config.explain": true,
  "config.keys": true,
  "config.section": true,
  "config.doctor": true,
  "config.doctor.fix": false,
  "config.set": false,
  "config.unset": false,
  "github.show": true,
  "github.policy.get": true,
  "project.policy.get": true,
  "session.list": true,
  "session.get": true,
  "session.status": true,
  "model.list": true,
};

/** `[group, readOnly]` for gh subcommands, keyed `<noun> <verb>`. */
const GH_COMMANDS: Readonly<Record<string, boolean>> = {
  "issue view": true,
  "issue list": true,
  "issue create": false,
  "issue comment": false,
  "issue edit": false,
  "issue close": false,
  "issue reopen": false,
  "pr view": true,
  "pr list": true,
  "pr diff": true,
  "pr checks": true,
  "pr create": false,
  "pr merge": false,
  "pr comment": false,
  "pr edit": false,
  "pr close": false,
  "pr ready": false,
  "run view": true,
  "run list": true,
  "run watch": true,
};

const GIT_COMMANDS: Readonly<Record<string, boolean>> = {
  status: true,
  diff: true,
  log: true,
  show: true,
  fetch: true,
  branch: true,
  push: false,
  commit: false,
  add: false,
  pull: false,
  merge: false,
  rebase: false,
  checkout: false,
  switch: false,
  stash: false,
  restore: false,
  reset: false,
  worktree: false,
};

/** Flags that are pure technical noise for a human reader. */
const BOOLEAN_NOISE_FLAGS: Readonly<Record<string, true>> = {
  "--json": true,
  "--no-color": true,
  "--plain": true,
};

function splitChain(command: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote) {
      cur += ch;
      if (ch === "\\" && quote === '"' && i + 1 < command.length) {
        cur += command[++i]!;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
    } else if (ch === "\\" && i + 1 < command.length) {
      cur += ch + command[++i]!;
    } else if (
      (ch === "&" && command[i + 1] === "&" && command[i - 1] !== ">") ||
      (ch === "|" && command[i + 1] === "|")
    ) {
      out.push(cur);
      cur = "";
      i++;
    } else if (ch === ";" || ch === "\n") {
      out.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out.map((s) => s.trim()).filter(Boolean);
}

/** Splits one simple command into words; stops at the first unquoted pipe. */
function tokenize(segment: string): string[] {
  const tokens: string[] = [];
  let cur = "";
  let has = false;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      else if (ch === "\\" && quote === '"' && i + 1 < segment.length) cur += segment[++i]!;
      else cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      has = true;
    } else if (ch === "\\" && i + 1 < segment.length) {
      cur += segment[++i]!;
      has = true;
    } else if (/\s/.test(ch)) {
      if (has) tokens.push(cur);
      cur = "";
      has = false;
    } else if (ch === "|") {
      break;
    } else {
      cur += ch;
      has = true;
    }
  }
  if (has) tokens.push(cur);
  return tokens;
}

function stripNoise(tokens: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (BOOLEAN_NOISE_FLAGS[tok]) continue;
    if (tok === "--session") {
      i++;
      continue;
    }
    if (tok.startsWith("--session=")) continue;
    out.push(tok);
  }
  return out;
}

function skipEnvAssignments(tokens: readonly string[]): string[] {
  let i = 0;
  while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i]!)) i++;
  return tokens.slice(i);
}

function isFlag(tok: string): boolean {
  return tok.startsWith("-") && tok.length > 1;
}

function extractRef(tokens: readonly string[]): string | undefined {
  for (const tok of tokens) {
    const m = /^#?(\d+)$/.exec(tok) ?? /\/(?:issues|pull)\/(\d+)\/?$/.exec(tok);
    if (m) return `#${m[1]}`;
  }
  return undefined;
}

function describeMira(
  tokens: readonly string[],
  t: TFunction,
  index: CommandIndex | undefined,
): Segment | null {
  const rest = stripNoise(tokens.slice(1));
  const wantsHelp = rest.some((tok) => tok === "--help" || tok === "-h");
  const words: string[] = [];
  for (const tok of rest) {
    if (isFlag(tok)) break;
    words.push(tok);
  }
  if (words.length === 0) return null;

  for (let n = Math.min(words.length, 4); n >= 1; n--) {
    const id = words.slice(0, n).join(".");
    const known = MIRA_COMMANDS[id];
    const entry = index?.get(id);
    if (known === undefined && !entry) continue;
    if (wantsHelp) {
      return {
        group: "mira.help",
        base: t("stream.cmd.help"),
        arg: words.slice(0, n).join(" "),
        argStyle: "dot",
        readOnly: true,
      };
    }
    const arg = words[n];
    let readOnly = known ?? entry?.kind === "query";
    if (id === "team.guard") readOnly = arg === undefined || arg === "status";
    const base =
      known !== undefined
        ? t(`stream.cmd.mira.${id.replace(/\./g, "_")}`)
        : (entry?.description.trim() ?? id);
    return {
      group: `mira.${id}`,
      base,
      ...(arg !== undefined ? { arg, argStyle: "dot" as const } : {}),
      readOnly,
    };
  }
  if (wantsHelp) {
    return {
      group: "mira.help",
      base: t("stream.cmd.help"),
      arg: words.join(" "),
      argStyle: "dot",
      readOnly: true,
    };
  }
  return null;
}

function describeGh(tokens: readonly string[], t: TFunction): Segment | null {
  const rest = stripNoise(tokens.slice(1));
  const noun = rest[0];
  const verb = rest[1];
  if (!noun || !verb) return null;
  const key = `${noun} ${verb}`;
  const readOnly = GH_COMMANDS[key];
  if (readOnly === undefined) return null;
  const ref = extractRef(rest.slice(2));
  return {
    group: `gh.${key}`,
    base: t(`stream.cmd.gh.${noun}_${verb}`),
    ...(ref ? { arg: ref, argStyle: "ref" as const } : {}),
    readOnly,
  };
}

function describeGit(tokens: readonly string[], t: TFunction): Segment | null {
  // Skip `-C <dir>` / `-c k=v` global options.
  let i = 1;
  while (i < tokens.length && (tokens[i] === "-C" || tokens[i] === "-c")) i += 2;
  const sub = tokens[i];
  if (!sub) return null;
  let readOnly = GIT_COMMANDS[sub];
  if (readOnly === undefined) return null;
  const args = tokens.slice(i + 1);
  const positional = args.filter((a) => !isFlag(a));
  let arg: string | undefined;
  if (sub === "push") {
    arg = positional[1];
  } else if (sub === "checkout" || sub === "switch") {
    arg = positional[0];
  } else if (sub === "branch") {
    // `git branch` lists; any name or delete/move flag changes state.
    readOnly = positional.length === 0 && !args.some((a) => /^-[dDmMcC]$|^--(delete|move|copy)$/.test(a));
  } else if (sub === "stash") {
    readOnly = positional[0] === "list" || positional[0] === "show";
  } else if (sub === "worktree") {
    readOnly = positional[0] === "list";
  }
  return {
    group: `git.${sub}`,
    base: t(`stream.cmd.git.${sub}`),
    ...(arg ? { arg, argStyle: "dot" as const } : {}),
    readOnly,
  };
}

function describeSegment(
  segment: string,
  t: TFunction,
  index: CommandIndex | undefined,
): Segment | null | "skip" {
  if (/<<|\$\(|`/.test(segment)) return null;
  const tokens = skipEnvAssignments(tokenize(segment));
  const head = tokens[0];
  if (!head) return null;
  if (head === "cd") return "skip";
  if (head === "mira" || head === "mira-dev") return describeMira(tokens, t, index);
  if (head === "gh") return describeGh(tokens, t);
  if (head === "git") return describeGit(tokens, t);
  return null;
}

function renderSegment(seg: Segment, t: TFunction): string {
  if (!seg.arg) return seg.base;
  return seg.argStyle === "ref"
    ? `${seg.base} ${seg.arg}`
    : t("stream.cmd.argJoin", { title: seg.base, arg: seg.arg });
}

/**
 * Readable title for a bash command, or `null` when no part of it is recognized
 * (the caller then shows the original command).
 */
export function describeBashCommand(
  command: string,
  t: TFunction,
  index?: CommandIndex,
): ReadableCommand | null {
  const parts = splitChain(command);
  const segments: Segment[] = [];
  let recognized = 0;
  for (const part of parts) {
    const seg = describeSegment(part, t, index);
    if (seg === "skip") continue;
    if (seg) {
      recognized++;
      segments.push(seg);
    } else {
      segments.push({
        group: `raw:${part}`,
        base: part.replace(/\s+/g, " "),
        readOnly: false,
      });
    }
  }
  if (recognized === 0 || segments.length === 0) return null;

  const first = segments[0]!;
  const readOnly = segments.every((s) => s.readOnly);
  if (segments.length === 1) {
    return { title: renderSegment(first, t), readOnly };
  }
  if (segments.every((s) => s.group === first.group)) {
    return {
      title: t("stream.cmd.groupCount", { title: first.base, count: segments.length }),
      readOnly,
    };
  }
  return {
    title: t("stream.cmd.more", {
      title: renderSegment(first, t),
      count: segments.length - 1,
    }),
    readOnly,
  };
}

export function buildCommandIndex(
  commands: readonly { id: string; description: string; kind?: "command" | "query" }[],
): CommandIndex {
  return new Map(
    commands.map((c) => [
      c.id,
      { description: c.description, ...(c.kind ? { kind: c.kind } : {}) },
    ]),
  );
}
