/**
 * Structured parser and path/label formatter for ACP / CLI-bridge thinking streams
 * (e.g. Magpie ACP `agy`, `claude`, `codex` models that emit line-oriented progress
 * markers `▸`, `✓`, `✗`, `… 等待 …` inside `thinking` blocks).
 *
 * Keeps ordinary LLM reasoning blocks untouched (`parseAcpThinking` returns `null`).
 */

export type AcpStepStatus = "running" | "done" | "error";

export type AcpStepKind = "file" | "tool" | "command";

export interface AcpThinkingStep {
  readonly id: string;
  readonly kind: AcpStepKind;
  readonly status: AcpStepStatus;
  /** Primary display text: filename, tool name, or shortened command. */
  readonly label: string;
  /** Secondary muted detail: shortened parent directory or compact tool args. */
  readonly detail?: string;
  /** Real untruncated path when `kind === "file"`, used for icon & tooltip. */
  readonly filePath?: string;
  /** Original unshortened line text for tooltip inspection. */
  readonly raw: string;
  /** Number of consecutive identical completed steps collapsed into this row. */
  readonly count: number;
}

export interface AcpWaitingNotice {
  readonly agent: string;
  readonly silent?: string;
  readonly raw: string;
}

export type AcpThinkingSegment =
  | { readonly kind: "prose"; readonly id: string; readonly text: string }
  | {
      readonly kind: "steps";
      readonly id: string;
      readonly steps: readonly AcpThinkingStep[];
      readonly waiting?: AcpWaitingNotice;
    };

export interface ParsedAcpThinking {
  readonly segments: readonly AcpThinkingSegment[];
  readonly totalSteps: number;
  readonly errorCount: number;
  readonly activeStep?: AcpThinkingStep;
  readonly lastStep?: AcpThinkingStep;
  readonly waiting?: AcpWaitingNotice;
}

export interface AcpThinkingSummary {
  readonly totalSteps: number;
  readonly errorCount: number;
  readonly activeStep?: AcpThinkingStep;
  readonly lastStep?: AcpThinkingStep;
  readonly waiting?: AcpWaitingNotice;
}

const ACP_MARKER_DETECT_RE = /(?:^|\n)\s*(?:[▸✓✗]\s+|…\s+等待\s+)/;
const START_LINE_RE = /^\s*▸\s+(.+)$/;
const DONE_LINE_RE = /^\s*([✓✗])\s+(.+)$/;
const WAITING_LINE_RE = /^\s*…\s+等待\s+(.+)$/;

const MIRA_WORKTREE_REL_RE = /^(?:\.\.\/)+\.mira\/worktrees\/[^/]+\/[^/]+\//;
const MIRA_WORKTREE_ABS_RE = /^\/(?:Users|home)\/[^/]+\/\.mira\/worktrees\/[^/]+\/[^/]+\//;
const REL_WORKSPACE_REPO_RE = /^(?:\.\.\/)+(?:Workspace|workspace|Projects|projects|Code|code)\/(?:github\.com|gitlab\.com)\/[^/]+\/[^/]+\//;
const HOME_ABS_RE = /^\/(?:Users|home)\/[^/]+\//;

const CMD_WORKTREE_ABS_RE = /\/(?:Users|home)\/[^/\s'"]+\/\.mira\/worktrees\/[^/\s'"]+\/[^/\s'"]+\//g;
const CMD_WORKTREE_REL_RE = /(?:\.\.\/)+\.mira\/worktrees\/[^/\s'"]+\/[^/\s'"]+\//g;
const CMD_HOME_ABS_RE = /\/(?:Users|home)\/[^/\s'"]+\//g;

const FILE_WITH_ABS_RE = /^File\s+(.+?):\s+((?:\/|~\/|[A-Za-z]:\\).+)$/;
const FILE_SIMPLE_RE = /^File\s+(.+)$/;
const RUN_WITH_ARGS_RE = /^Run\s+([A-Za-z0-9_.:-]+):\s*(.+)$/;
const RUN_SIMPLE_RE = /^Run\s+([A-Za-z0-9_.:-]+)$/;

/** Fast check for whether a thinking block contains ACP progress markers. */
export function hasAcpThinkingMarkers(thinking: string): boolean {
  if (!thinking) return false;
  return ACP_MARKER_DETECT_RE.test(thinking);
}

/** Shortens verbose worktree/cwd/home prefixes in a single file path. */
export function shortenAcpPath(rawPath: string, cwd?: string): string {
  let normalized = rawPath.trim().replace(/\\/g, "/");
  if (!normalized) return normalized;

  if (cwd) {
    const cleanCwd = cwd.trim().replace(/\\/g, "/").replace(/\/+$/, "");
    if (cleanCwd && normalized.startsWith(`${cleanCwd}/`)) {
      normalized = normalized.slice(cleanCwd.length + 1);
    }
  }

  normalized = normalized
    .replace(MIRA_WORKTREE_REL_RE, "")
    .replace(MIRA_WORKTREE_ABS_RE, "")
    .replace(REL_WORKSPACE_REPO_RE, "")
    .replace(HOME_ABS_RE, "~/");

  return normalized;
}

/** Shortens verbose worktree/cwd/home paths embedded inside a shell command. */
export function shortenAcpCommand(command: string, cwd?: string): string {
  let out = command.trim();
  if (!out) return out;

  if (cwd) {
    const cleanCwd = cwd.trim().replace(/\\/g, "/").replace(/\/+$/, "");
    if (cleanCwd) {
      out = out.split(`${cleanCwd}/`).join("");
      out = out.split(cleanCwd).join(".");
    }
  }

  out = out
    .replace(CMD_WORKTREE_ABS_RE, "")
    .replace(CMD_WORKTREE_REL_RE, "")
    .replace(CMD_HOME_ABS_RE, "~/");

  return out;
}

function compactDirPath(dir: string, maxLen = 52): string {
  if (dir.length <= maxLen) return dir;
  const parts = dir.split("/").filter(Boolean);
  if (parts.length <= 3) return dir;
  const head = parts[0]!;
  const tail = parts.slice(-2).join("/");
  const candidate = `${head}/…/${tail}`;
  return candidate.length < dir.length ? candidate : dir;
}

function isTruncatedText(text: string): boolean {
  return text.endsWith("...") || text.endsWith("…");
}

function formatFileParts(
  relRaw: string,
  absRaw: string | undefined,
  cwd?: string,
): { label: string; detail?: string; filePath?: string } {
  const relClean = shortenAcpPath(relRaw, cwd);
  const absClean = absRaw ? shortenAcpPath(absRaw, cwd) : undefined;

  let chosen = relClean;
  if (absClean) {
    const relTrunc = isTruncatedText(relClean);
    const absTrunc = isTruncatedText(absClean);
    if (relTrunc && !absTrunc) {
      chosen = absClean;
    } else if (relTrunc && absTrunc) {
      // Pick whichever retains more characters after stripping verbose prefixes
      chosen = absClean.length > relClean.length ? absClean : relClean;
    } else if (!relTrunc && relClean.startsWith("../") && !absClean.startsWith("../")) {
      chosen = absClean;
    }
  }

  const filePath =
    absRaw && !isTruncatedText(absRaw)
      ? absRaw.trim()
      : !isTruncatedText(relRaw) && !relRaw.trim().startsWith("../")
        ? relRaw.trim()
        : undefined;

  const lastSlash = chosen.lastIndexOf("/");
  if (lastSlash <= 0 || lastSlash === chosen.length - 1) {
    return {
      label: chosen,
      ...(filePath ? { filePath } : {}),
    };
  }

  const dir = chosen.slice(0, lastSlash);
  const base = chosen.slice(lastSlash + 1);

  // If the trailing segment was cut off mid-directory/package (e.g. `co...` or `i...`),
  // keep the last two segments together so the user still sees meaningful context.
  if (isTruncatedText(base) && base.length <= 8) {
    const prevSlash = dir.lastIndexOf("/");
    if (prevSlash > 0) {
      return {
        label: chosen.slice(prevSlash + 1),
        detail: compactDirPath(dir.slice(0, prevSlash)),
        ...(filePath ? { filePath } : {}),
      };
    }
  }

  return {
    label: base,
    detail: compactDirPath(dir),
    ...(filePath ? { filePath } : {}),
  };
}

function formatRunArgs(toolName: string, rawArgs: string | undefined): string | undefined {
  const args = rawArgs?.trim();
  if (!args) return undefined;

  // Suppress noisy raw/truncated JSON payloads (especially `update_steps: [{"status":...}]`)
  if (args.startsWith("[") || args.startsWith("{")) {
    if (toolName === "update_steps") {
      const activeMatch =
        /"status"\s*:\s*"in_progress"\s*,\s*"title"\s*:\s*"([^"]+)"/.exec(args) ??
        /"title"\s*:\s*"([^"]+)"\s*,\s*"status"\s*:\s*"in_progress"/.exec(args);
      if (activeMatch?.[1]) {
        return activeMatch[1];
      }
      const doneCount = (args.match(/"status"\s*:\s*"done"/g) ?? []).length;
      if (doneCount > 0) {
        return `${doneCount} done`;
      }
      return undefined;
    }
    if (args.length > 44 || isTruncatedText(args)) {
      return undefined;
    }
  }

  return args;
}

interface ParsedStepBody {
  readonly kind: AcpStepKind;
  readonly matchTitle: string;
  readonly label: string;
  readonly detail?: string;
  readonly filePath?: string;
}

function parseStepBody(rawBody: string, cwd?: string): ParsedStepBody {
  const fileAbs = FILE_WITH_ABS_RE.exec(rawBody);
  if (fileAbs?.[1] && fileAbs[2]) {
    const formatted = formatFileParts(fileAbs[1], fileAbs[2], cwd);
    return {
      kind: "file",
      matchTitle: `File ${fileAbs[1]}`,
      ...formatted,
    };
  }

  const fileSimple = FILE_SIMPLE_RE.exec(rawBody);
  if (fileSimple?.[1]) {
    const formatted = formatFileParts(fileSimple[1], undefined, cwd);
    return {
      kind: "file",
      matchTitle: rawBody,
      ...formatted,
    };
  }

  const runWithArgs = RUN_WITH_ARGS_RE.exec(rawBody);
  if (runWithArgs?.[1]) {
    const detail = formatRunArgs(runWithArgs[1], runWithArgs[2]);
    return {
      kind: "tool",
      matchTitle: `Run ${runWithArgs[1]}`,
      label: runWithArgs[1],
      ...(detail ? { detail } : {}),
    };
  }

  const runSimple = RUN_SIMPLE_RE.exec(rawBody);
  if (runSimple?.[1]) {
    return {
      kind: "tool",
      matchTitle: rawBody,
      label: runSimple[1],
    };
  }

  return {
    kind: "command",
    matchTitle: rawBody,
    label: shortenAcpCommand(rawBody, cwd),
  };
}

function parseWaitingLine(
  rest: string,
  raw: string,
): { notice: AcpWaitingNotice; gluedProse?: string } {
  const trimmed = rest.trim();
  const agentMatch = /^([^\s（(，,]+)/.exec(trimmed);
  const agent = agentMatch?.[1] ?? "agent";
  const afterAgent = trimmed.slice(agent.length);

  // Match optional parenthesized previous-step note `(上一步 ...)` / `（上一步 ...）`
  let cursor = afterAgent;
  const openParen = cursor[0];
  if (openParen === "（" || openParen === "(") {
    const closeChar = openParen === "（" ? "）" : ")";
    const closeIdx = cursor.indexOf(closeChar);
    if (closeIdx < 0) {
      // Truncated mid-parenthesis; no glued prose
      return { notice: { agent, raw } };
    }
    cursor = cursor.slice(closeIdx + 1);
  }

  // Match optional silent duration `，静默 139s` followed by any glued prose
  const silentMatch = /^[，,]\s*(静默\s*\d+(?:\.\d+)?[smh]?)(.*)$/.exec(cursor);
  if (silentMatch?.[1]) {
    const silent = silentMatch[1];
    const trailing = silentMatch[2]?.trim();
    const cleanRaw = trailing ? raw.slice(0, raw.length - trailing.length).trim() : raw;
    return {
      notice: { agent, silent, raw: cleanRaw },
      ...(trailing ? { gluedProse: trailing } : {}),
    };
  }

  const trailing = cursor.trim();
  return {
    notice: { agent, raw },
    ...(trailing && !/^[，,]/.test(trailing) ? { gluedProse: trailing } : {}),
  };
}

/** Formats a single ACP step into a concise one-line status label for headers and status bars. */
export function formatAcpStepInlineText(step: AcpThinkingStep): string {
  if (step.kind === "tool" && step.detail) {
    return `${step.label} · ${step.detail}`;
  }
  return step.label;
}

/**
 * Fallback glued-prose splitter when a `✓`/`✗` line had no preceding `▸` step
 * and upstream omitted a newline between a truncated command (`...`) and the next thought.
 */
function splitFallbackGluedProse(body: string): { stepText: string; gluedProse?: string } {
  const ellipsisIdx = body.indexOf("...");
  if (ellipsisIdx > 0) {
    const afterIdx = ellipsisIdx + 3;
    const after = body.slice(afterIdx);
    if (after.length >= 4 && /^[A-Z\u4e00-\u9fff]/.test(after)) {
      return {
        stepText: body.slice(0, afterIdx),
        gluedProse: after,
      };
    }
  }
  return { stepText: body };
}

interface MutableStep {
  id: string;
  kind: AcpStepKind;
  status: AcpStepStatus;
  matchTitle: string;
  rawBody: string;
  label: string;
  detail?: string;
  filePath?: string;
  raw: string;
}

function collapseConsecutiveDoneSteps(steps: readonly MutableStep[]): AcpThinkingStep[] {
  const out: AcpThinkingStep[] = [];
  for (const s of steps) {
    const prev = out[out.length - 1];
    if (
      prev &&
      s.status === "done" &&
      prev.status === "done" &&
      prev.kind === s.kind &&
      prev.label === s.label &&
      prev.detail === s.detail
    ) {
      out[out.length - 1] = { ...prev, count: prev.count + 1 };
      continue;
    }
    out.push({
      id: s.id,
      kind: s.kind,
      status: s.status,
      label: s.label,
      ...(s.detail !== undefined ? { detail: s.detail } : {}),
      ...(s.filePath !== undefined ? { filePath: s.filePath } : {}),
      raw: s.raw,
      count: 1,
    });
  }
  return out;
}

/**
 * Parses an ACP-style thinking string into interleaved prose and structured step segments.
 * Returns `null` for regular LLM thinking blocks that contain no ACP markers.
 */
export function parseAcpThinking(
  thinking: string,
  options?: { readonly streaming?: boolean; readonly cwd?: string },
): ParsedAcpThinking | null {
  if (!hasAcpThinkingMarkers(thinking)) {
    return null;
  }

  const streaming = options?.streaming ?? false;
  const cwd = options?.cwd;
  const lines = thinking.split("\n");

  const segments: AcpThinkingSegment[] = [];
  let proseLines: string[] = [];
  let currentSteps: MutableStep[] = [];
  let openSteps: MutableStep[] = [];
  let pendingWaiting: AcpWaitingNotice | undefined;
  let seq = 0;

  const flushProse = () => {
    const joined = proseLines.join("\n").trim();
    proseLines = [];
    if (joined) {
      segments.push({ kind: "prose", id: `prose-${seq++}`, text: joined });
    }
  };

  const flushSteps = (waiting?: AcpWaitingNotice) => {
    if (currentSteps.length === 0 && !waiting) return;
    const collapsed = collapseConsecutiveDoneSteps(currentSteps);
    currentSteps = [];
    openSteps = [];
    segments.push({
      kind: "steps",
      id: `steps-${seq++}`,
      steps: collapsed,
      ...(waiting ? { waiting } : {}),
    });
  };

  for (const rawLine of lines) {
    const startMatch = START_LINE_RE.exec(rawLine);
    if (startMatch?.[1]) {
      pendingWaiting = undefined;
      flushProse();
      const rawBody = startMatch[1].trim();
      const parsed = parseStepBody(rawBody, cwd);
      const step: MutableStep = {
        id: `step-${seq++}`,
        kind: parsed.kind,
        status: "running",
        matchTitle: parsed.matchTitle,
        rawBody,
        label: parsed.label,
        ...(parsed.detail !== undefined ? { detail: parsed.detail } : {}),
        ...(parsed.filePath !== undefined ? { filePath: parsed.filePath } : {}),
        raw: rawLine.trim(),
      };
      currentSteps.push(step);
      openSteps.push(step);
      continue;
    }

    const doneMatch = DONE_LINE_RE.exec(rawLine);
    if (doneMatch?.[1] && doneMatch[2]) {
      pendingWaiting = undefined;
      flushProse();
      const nextStatus: AcpStepStatus = doneMatch[1] === "✓" ? "done" : "error";
      const body = doneMatch[2].trim();

      // 1. Exact match against an open `▸` step (most recent first)
      let matchedIdx = -1;
      for (let i = openSteps.length - 1; i >= 0; i--) {
        const candidate = openSteps[i]!;
        if (candidate.matchTitle === body || candidate.rawBody === body) {
          matchedIdx = i;
          break;
        }
      }

      // 2. Prefix match to detach prose glued directly onto `✓ <title>` when upstream omitted `\n`
      let gluedProse: string | undefined;
      if (matchedIdx < 0) {
        let bestLen = -1;
        for (let i = openSteps.length - 1; i >= 0; i--) {
          const candidate = openSteps[i]!;
          if (
            body.length > candidate.matchTitle.length &&
            body.startsWith(candidate.matchTitle) &&
            candidate.matchTitle.length > bestLen
          ) {
            matchedIdx = i;
            bestLen = candidate.matchTitle.length;
          }
        }
        if (matchedIdx >= 0) {
          gluedProse = body.slice(openSteps[matchedIdx]!.matchTitle.length).trim();
        }
      }

      if (matchedIdx >= 0) {
        const matched = openSteps[matchedIdx]!;
        matched.status = nextStatus;
        openSteps.splice(matchedIdx, 1);
      } else {
        const split = splitFallbackGluedProse(body);
        gluedProse = split.gluedProse?.trim();
        const parsed = parseStepBody(split.stepText, cwd);
        currentSteps.push({
          id: `step-${seq++}`,
          kind: parsed.kind,
          status: nextStatus,
          matchTitle: parsed.matchTitle,
          rawBody: split.stepText,
          label: parsed.label,
          ...(parsed.detail !== undefined ? { detail: parsed.detail } : {}),
          ...(parsed.filePath !== undefined ? { filePath: parsed.filePath } : {}),
          raw: rawLine.trim(),
        });
      }

      if (gluedProse) {
        flushSteps();
        proseLines.push(gluedProse);
      }
      continue;
    }

    const waitingMatch = WAITING_LINE_RE.exec(rawLine);
    if (waitingMatch?.[1]) {
      const { notice, gluedProse } = parseWaitingLine(waitingMatch[1], rawLine.trim());
      if (gluedProse) {
        pendingWaiting = undefined;
        flushSteps();
        proseLines.push(gluedProse);
      } else {
        pendingWaiting = notice;
      }
      continue;
    }

    if (rawLine.trim().length === 0) {
      if (proseLines.length > 0) {
        proseLines.push("");
      }
      continue;
    }

    pendingWaiting = undefined;
    flushSteps();
    proseLines.push(rawLine);
  }

  flushProse();
  const activeWaiting = streaming ? pendingWaiting : undefined;
  flushSteps(activeWaiting);

  let totalSteps = 0;
  let errorCount = 0;
  let activeStep: AcpThinkingStep | undefined;
  let lastStep: AcpThinkingStep | undefined;
  for (const seg of segments) {
    if (seg.kind !== "steps") continue;
    for (const s of seg.steps) {
      totalSteps += s.count;
      if (s.status === "error") {
        errorCount += s.count;
      }
      lastStep = s;
      if (streaming && s.status === "running") {
        activeStep = s;
      }
    }
  }

  if (totalSteps === 0 && !activeWaiting) {
    return null;
  }

  return {
    segments,
    totalSteps,
    errorCount,
    ...(activeStep ? { activeStep } : {}),
    ...(lastStep ? { lastStep } : {}),
    ...(activeWaiting ? { waiting: activeWaiting } : {}),
  };
}

/**
 * Extracts a lightweight live/completed summary from an ACP thinking block for
 * collapsed headers and `RunningStatusBar`. Returns `null` for ordinary thinking.
 */
export function summarizeAcpThinking(
  thinking: string,
  options?: { readonly streaming?: boolean; readonly cwd?: string },
): AcpThinkingSummary | null {
  const parsed = parseAcpThinking(thinking, options);
  if (!parsed) return null;
  return {
    totalSteps: parsed.totalSteps,
    errorCount: parsed.errorCount,
    ...(parsed.activeStep ? { activeStep: parsed.activeStep } : {}),
    ...(parsed.lastStep ? { lastStep: parsed.lastStep } : {}),
    ...(parsed.waiting ? { waiting: parsed.waiting } : {}),
  };
}
