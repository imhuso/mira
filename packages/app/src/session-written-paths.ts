import * as fs from "node:fs";
import * as path from "node:path";
import { expandHomePath } from "./mira-config.ts";
import { parseHashlinePatch } from "./tools/hashline.ts";

/**
 * Which workspace paths a runtime event proves the session wrote.
 *
 * `paths` are raw (possibly relative) paths as the tool saw them; resolve them
 * against the session's cwd. `opaque` means the event wrote to the workspace but
 * the touched paths cannot be known (shell commands, unparseable patches), so the
 * caller must attribute every dirty file in the checkout to the session.
 */
export interface WrittenPathsFromEvent {
  readonly paths: readonly string[];
  readonly opaque: boolean;
}

const NONE: WrittenPathsFromEvent = { paths: [], opaque: false };
const OPAQUE: WrittenPathsFromEvent = { paths: [], opaque: true };

const PATH_KEYS = ["path", "file_path", "filePath", "Path", "TargetFile"] as const;

/** Tools whose single target path sits in a path-like input field. */
const PATH_TOOL_NAMES: Readonly<Record<string, true>> = {
  write: true,
  write_file: true,
  create: true,
  create_file: true,
  delete: true,
  delete_file: true,
  remove_file: true,
  edit: true,
  edit_file: true,
  multiedit: true,
  multi_edit: true,
  replace: true,
  patch: true,
  apply_patch: true,
  ast_edit: true,
  notebook_edit: true,
};

/** `*** Update File: a` (Codex-style) and `+++ b/a` (unified diff) headers. */
const PATCH_HEADER =
  /^(?:\*\*\* (?:Add|Update|Delete) File: |\*\*\* Move to: |\+\+\+ (?:b\/)?|--- (?:a\/)?)(.+?)\s*$/;

function pathFromInput(inp: Readonly<Record<string, unknown>>): string | null {
  for (const key of PATH_KEYS) {
    const v = inp[key];
    if (typeof v === "string" && v.trim().length > 0) return v.trim();
  }
  return null;
}

function pathsFromPatchText(text: string): string[] {
  const out: string[] = [];
  try {
    for (const blk of parseHashlinePatch(text)) {
      if (blk.path) out.push(blk.path);
      if (blk.moveTo) out.push(blk.moveTo);
    }
  } catch {
    // Not a hashline patch; fall through to diff headers.
  }
  if (out.length > 0) return out;
  for (const line of text.split(/\r?\n/)) {
    const m = PATCH_HEADER.exec(line);
    if (m && m[1] && m[1] !== "/dev/null") out.push(m[1]);
  }
  return out;
}

/** The runtime event fields this module reads (`file.changed` / `tool.start`). */
export interface WriteEventLike {
  readonly type?: unknown;
  readonly id?: unknown;
  readonly path?: unknown;
  readonly name?: unknown;
  readonly input?: unknown;
}

/**
 * Paths written by one runtime event. `isShellWrite` decides whether a shell tool
 * call modifies the workspace (shared with the `wroteFiles` heuristic).
 */
export function writtenPathsFromEvent(
  event: WriteEventLike,
  isShellWrite: (toolName: string, input: unknown) => boolean,
): WrittenPathsFromEvent {
  if (event.type === "file.changed") {
    return typeof event.path === "string" && event.path.trim()
      ? { paths: [event.path.trim()], opaque: false }
      : OPAQUE;
  }
  if (event.type !== "tool.start" || typeof event.name !== "string") return NONE;
  const name = event.name.trim().toLowerCase();
  if (!PATH_TOOL_NAMES[name]) {
    return isShellWrite(event.name, event.input) ? OPAQUE : NONE;
  }
  const inp = event.input;
  if (!inp || typeof inp !== "object" || Array.isArray(inp)) return OPAQUE;
  const fields = inp as Readonly<Record<string, unknown>>;
  const paths: string[] = [];
  const top = pathFromInput(fields);
  if (top) paths.push(top);
  for (const key of ["patch", "input"] as const) {
    const text = fields[key];
    if (typeof text === "string" && text.trim()) {
      paths.push(...pathsFromPatchText(text));
    }
  }
  return paths.length > 0 ? { paths, opaque: false } : OPAQUE;
}

/** Absolute, normalized form of a raw tool path relative to the session's cwd. */
export function resolveWrittenPath(rawPath: string, cwd: string): string {
  const expanded = expandHomePath(rawPath);
  return path.isAbsolute(expanded)
    ? path.normalize(expanded)
    : path.resolve(cwd, expanded);
}

/** `realpath` that tolerates deleted files by resolving the nearest parent. */
export function realpathLoose(absPath: string): string {
  try {
    return fs.realpathSync(absPath);
  } catch {
    const parent = path.dirname(absPath);
    if (parent === absPath) return absPath;
    return path.join(realpathLoose(parent), path.basename(absPath));
  }
}
