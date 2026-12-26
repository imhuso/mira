import type { UserShellRunSource, UserShellRunStatus } from "@mira/ui-api";
import { getEffectivePreferredProject } from "../store/effective-project.ts";
import {
  getCoreClient,
  isDraftSessionId,
  useSessionStore,
} from "../store/session-store.ts";

const EXECUTABLE_SHELL_LANGS = new Set([
  "bash",
  "sh",
  "zsh",
  "shell",
  "console",
]);

export function isExecutableShellFence(
  rawLang: string,
  filePath?: string | null,
): boolean {
  if (filePath) return false;
  return EXECUTABLE_SHELL_LANGS.has(rawLang.trim().toLowerCase());
}

/**
 * Extracts a clean executable shell command or script from a fenced shell block:
 * - For `console` fences (`$ cmd` interleaved with sample output), extracts only
 *   `$ ` prompt lines (including backslash line continuations). If no `$ ` prompt
 *   lines exist, returns the trimmed block verbatim.
 * - For `bash`/`sh`/`zsh`/`shell` fences, strips leading `$ ` prompts ONLY when
 *   every non-empty, non-comment command root line begins with `$ `, preserving
 *   multi-line scripts, heredocs, and `$VAR` lines intact.
 */
export function extractExecutableShellCommand(
  rawCode: string,
  rawLang = "bash",
): string {
  const trimmed = rawCode.trim();
  if (!trimmed) return "";

  const lang = rawLang.trim().toLowerCase();
  const lines = rawCode.replace(/\r\n/g, "\n").split("\n");

  if (lang === "console") {
    const extracted: string[] = [];
    let inContinuation = false;
    let sawPrompt = false;
    for (const line of lines) {
      if (inContinuation) {
        extracted.push(line);
        inContinuation = line.trimEnd().endsWith("\\");
        continue;
      }
      const promptMatch = /^\s*\$\s+(.+)$/.exec(line);
      if (promptMatch?.[1]) {
        sawPrompt = true;
        extracted.push(promptMatch[1]);
        inContinuation = promptMatch[1].trimEnd().endsWith("\\");
      }
    }
    if (sawPrompt) {
      return extracted.join("\n").trim();
    }
    return trimmed;
  }

  // Check if all non-empty, non-comment root lines use `$ <cmd>` prompt notation
  const rootNonCommentLines: string[] = [];
  let continuing = false;
  for (const line of lines) {
    const t = line.trim();
    if (!continuing) {
      if (t.length === 0 || t.startsWith("#")) {
        continue;
      }
      rootNonCommentLines.push(line);
    }
    continuing = t.endsWith("\\");
  }

  if (
    rootNonCommentLines.length > 0 &&
    rootNonCommentLines.every((l) => /^\s*\$\s+\S/.test(l))
  ) {
    const cleaned: string[] = [];
    let inCont = false;
    for (const line of lines) {
      const t = line.trim();
      if (!inCont && t.length > 0 && !t.startsWith("#")) {
        cleaned.push(line.replace(/^(\s*)\$\s+/, "$1"));
      } else {
        cleaned.push(line);
      }
      inCont = t.endsWith("\\");
    }
    return cleaned.join("\n").trim();
  }

  return trimmed;
}

export async function ensureActiveMaterializedSessionId(
  explicitSessionId?: string | null,
): Promise<string | null> {
  const store = useSessionStore.getState();
  const targetId = explicitSessionId ?? store.activeSessionId;
  if (targetId && !isDraftSessionId(targetId)) {
    return targetId;
  }
  const activeProject = getEffectivePreferredProject();
  if (!activeProject?.path) {
    return null;
  }
  const created = await store.createSession(activeProject.path);
  return created?.id ?? null;
}

export interface DispatchUserShellOptions {
  readonly sessionId?: string | null;
  readonly command: string;
  readonly includeInContext: boolean;
  readonly autoContinue?: boolean;
  readonly source: UserShellRunSource;
}

export interface DispatchUserShellResponse {
  readonly ok: boolean;
  readonly started?: boolean;
  readonly sessionId?: string;
  readonly runId: string;
  readonly command: string;
  readonly cwd: string;
  readonly status: UserShellRunStatus;
  readonly includeInContext: boolean;
  readonly blocked?: boolean;
  readonly reason?: string;
}

export async function dispatchUserShellRun(
  options: DispatchUserShellOptions,
): Promise<DispatchUserShellResponse | null> {
  const sessionId = await ensureActiveMaterializedSessionId(options.sessionId);
  if (!sessionId) return null;
  const res = await getCoreClient().dispatch<
    {
      sessionId: string;
      command: string;
      includeInContext: boolean;
      wait: boolean;
      autoContinue: boolean;
      source: UserShellRunSource;
    },
    DispatchUserShellResponse
  >({
    name: "session.runShell",
    payload: {
      sessionId,
      command: options.command,
      includeInContext: options.includeInContext,
      wait: false,
      autoContinue: options.autoContinue === true,
      source: options.source,
    },
  });
  return res ? { ...res, sessionId: res.sessionId ?? sessionId } : null;
}

export async function dispatchAbortUserShell(
  sessionId: string,
  runId?: string,
): Promise<{ readonly ok: boolean; readonly abortedRunIds: readonly string[] }> {
  return getCoreClient().dispatch({
    name: "session.abortShell",
    payload: {
      sessionId,
      ...(runId ? { runId } : {}),
    },
  });
}

export async function dispatchSetUserShellContext(
  sessionId: string,
  runId: string,
  includeInContext: boolean,
): Promise<{
  readonly ok: boolean;
  readonly includeInContext: boolean;
  readonly sentToModel: boolean;
}> {
  return getCoreClient().dispatch({
    name: "session.setShellContext",
    payload: {
      sessionId,
      runId,
      includeInContext,
    },
  });
}

export async function dispatchOpenShellInTerminal(options: {
  readonly sessionId?: string | null;
  readonly cwd?: string | null;
  readonly command: string;
  readonly appId?: string;
}): Promise<{
  readonly ok: boolean;
  readonly path: string;
  readonly appId: string;
  readonly label: string;
}> {
  const store = useSessionStore.getState();
  const rawSid = options.sessionId ?? store.activeSessionId;
  const sessionId =
    rawSid && !isDraftSessionId(rawSid) ? rawSid : undefined;
  const cwd = options.cwd ?? getEffectivePreferredProject()?.path;
  return getCoreClient().dispatch({
    name: "session.openShellInTerminal",
    payload: {
      command: options.command,
      ...(sessionId ? { sessionId } : {}),
      ...(cwd ? { cwd } : {}),
      ...(options.appId ? { appId: options.appId } : {}),
    },
  });
}
