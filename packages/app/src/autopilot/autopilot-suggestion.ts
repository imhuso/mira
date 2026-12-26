export interface AutopilotSuggestion {
  readonly message: string;
  readonly command: string;
}

export interface ExternalStartSummary {
  readonly cwd: string;
  readonly sessionCount: number;
  readonly issueIds: readonly string[];
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

function positiveInt(raw: unknown): number | undefined {
  const value = typeof raw === "number" ? raw : Number(raw);
  return Number.isInteger(value) && value > 0 ? value : undefined;
}

function legacyGithubId(raw: unknown): string | undefined {
  const value = positiveInt(raw);
  if (value !== undefined) return `github:${value}`;
  if (typeof raw !== "string") return undefined;
  const match = /#(\d+)\s*$/.exec(raw.trim()) ?? /^github:(\d+)$/.exec(raw.trim());
  if (!match) return undefined;
  const n = positiveInt(match[1]);
  return n === undefined ? undefined : `github:${n}`;
}

function canonicalIssueId(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  const separator = trimmed.indexOf(":");
  if (separator <= 0 || separator >= trimmed.length - 1) return undefined;
  return trimmed;
}

function readLegacyGithubNumberList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    const id = legacyGithubId(item);
    if (id !== undefined && !out.includes(id)) out.push(id);
  }
  return out;
}

function parseLegacyGithubNumbersParam(raw: unknown): string[] {
  if (Array.isArray(raw)) return readLegacyGithubNumberList(raw);
  if (typeof raw !== "string") return [];
  const out: string[] = [];
  for (const part of raw.split(/[,\s]+/)) {
    const id = legacyGithubId(part);
    if (id !== undefined && !out.includes(id)) out.push(id);
  }
  return out;
}

function readIssueIdsList(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    const out: string[] = [];
    for (const item of raw) {
      if (typeof item !== "string") continue;
      const id = item.trim();
      if (id && !out.includes(id)) out.push(id);
    }
    return out;
  }
  if (typeof raw !== "string") return [];
  const out: string[] = [];
  for (const part of raw.split(/[,\s]+/)) {
    const id = part.trim();
    if (id && !out.includes(id)) out.push(id);
  }
  return out;
}

function startedEntryIssueId(
  entry: Readonly<Record<string, unknown>>,
  method: string,
): string | undefined {
  if (method === "issue.start") {
    const id = canonicalIssueId(entry.id);
    if (id) return id;
    const providerId =
      typeof entry.providerId === "string" ? entry.providerId.trim() : "";
    const rawKey = entry.key;
    const key =
      typeof rawKey === "string" || typeof rawKey === "number"
        ? String(rawKey).trim()
        : "";
    if (providerId && key) return `${providerId}:${key}`;
    return canonicalIssueId(entry.issueId);
  }
  return (
    legacyGithubId(entry.issueNumber) ??
    legacyGithubId(entry.key) ??
    legacyGithubId(entry.id)
  );
}

function fallbackIssueIds(
  method: string,
  rec: Readonly<Record<string, unknown>>,
  data: Readonly<Record<string, unknown>> | undefined,
  params: Readonly<Record<string, unknown>>,
): string[] {
  if (method === "issue.start") {
    const fromResult = readIssueIdsList(data?.issueIds);
    if (fromResult.length > 0) return fromResult;
    const fromTop = readIssueIdsList(rec.issueIds);
    if (fromTop.length > 0) return fromTop;
    const fromParams = readIssueIdsList(params.ids);
    if (fromParams.length > 0) return fromParams;
    return readIssueIdsList(params.id);
  }
  const fromData = readLegacyGithubNumberList(data?.issueNumbers);
  if (fromData.length > 0) return fromData;
  const fromTop = readLegacyGithubNumberList(rec.issueNumbers);
  if (fromTop.length > 0) return fromTop;
  if (method === "github.start") {
    const single = legacyGithubId(params.number);
    return single ? [single] : [];
  }
  return parseLegacyGithubNumbersParam(params.numbers);
}

export function isExternalAutopilotStartCall(
  method: string,
  params: unknown,
): boolean {
  if (
    method !== "issue.start" &&
    method !== "github.start" &&
    method !== "github.start-batch"
  ) {
    return false;
  }
  const rec = asRecord(params);
  if (rec?.externalCaller !== true) return false;
  if (typeof rec.invokerSessionId === "string" && rec.invokerSessionId.trim()) {
    return false;
  }
  return true;
}

/**
 * Extract the sessions actually started by `issue.start` (and legacy
 * `github.start` / `github.start-batch`) from both result shapes.
 */
export function summarizeExternalStartResult(
  method: string,
  params: Readonly<Record<string, unknown>>,
  result: unknown,
): ExternalStartSummary | undefined {
  if (
    method !== "issue.start" &&
    method !== "github.start" &&
    method !== "github.start-batch"
  ) {
    return undefined;
  }
  const rec = asRecord(result);
  if (!rec) return undefined;
  if (rec.ok === false || rec.skipped === true) return undefined;

  const data = asRecord(rec.data);
  const navigate = asRecord(rec.navigate);
  const paramCwd = typeof params.cwd === "string" && params.cwd.trim()
    ? params.cwd
    : undefined;
  const navigateCwd =
    typeof navigate?.cwd === "string" && navigate.cwd.trim()
      ? navigate.cwd
      : undefined;
  const cwd = paramCwd ?? navigateCwd;
  if (!cwd) return undefined;

  const sessions = new Map<string, Set<string>>();
  const add = (sessionId: string, issueId?: string): void => {
    if (!sessionId.trim()) return;
    let ids = sessions.get(sessionId);
    if (!ids) {
      ids = new Set<string>();
      sessions.set(sessionId, ids);
    }
    if (issueId) ids.add(issueId);
  };

  const started = Array.isArray(data?.started)
    ? data.started
        .map((entry) => asRecord(entry))
        .filter((entry): entry is Record<string, unknown> => Boolean(entry))
    : [];
  for (const entry of started) {
    const sessionId = typeof entry.sessionId === "string" ? entry.sessionId : undefined;
    if (!sessionId) continue;
    add(sessionId, startedEntryIssueId(entry, method));
  }

  const fallbackIds = fallbackIssueIds(method, rec, data, params);

  const topSessionId =
    typeof rec.sessionId === "string" && rec.sessionId.trim()
      ? rec.sessionId
      : typeof data?.sessionId === "string" && data.sessionId.trim()
        ? data.sessionId
        : undefined;
  if (topSessionId) {
    add(topSessionId);
    const ids = sessions.get(topSessionId);
    if (ids) {
      if (fallbackIds.length > 0) {
        for (const id of fallbackIds) ids.add(id);
      } else {
        for (const entry of started) {
          if (entry.sessionId !== topSessionId) continue;
          const id = startedEntryIssueId(entry, method);
          if (id) ids.add(id);
        }
      }
    }
  }

  const sessionIds = Array.isArray(rec.sessionIds)
    ? rec.sessionIds.filter(
        (id): id is string => typeof id === "string" && id.trim().length > 0,
      )
    : Array.isArray(data?.sessionIds)
      ? data.sessionIds.filter(
          (id): id is string => typeof id === "string" && id.trim().length > 0,
        )
      : [];
  for (const sessionId of sessionIds) {
    add(sessionId);
    const ids = sessions.get(sessionId);
    if (ids && ids.size === 0) {
      for (const id of fallbackIds) ids.add(id);
    }
  }

  if (sessions.size === 0) return undefined;

  const issueIds: string[] = [];
  for (const ids of sessions.values()) {
    for (const id of ids) {
      if (!issueIds.includes(id)) issueIds.push(id);
    }
  }
  if (issueIds.length === 0) issueIds.push(...fallbackIds);

  return {
    cwd,
    sessionCount: sessions.size,
    issueIds,
  };
}

export function buildAutopilotSuggestion(
  cwd: string,
  issueIds: readonly string[],
): AutopilotSuggestion {
  const commandCwd = /[\s"'\\]/.test(cwd)
    ? `"${cwd.replace(/(["\\])/g, "\\$1")}"`
    : cwd;
  const command = `mira autopilot start --cwd ${commandCwd} --ids ${issueIds.join(",")}`;
  const message =
    `Ask the user whether Mira should manage these issues with autopilot ` +
    `(Mira answers session questions, merges and archives completed work, and advances batches automatically; ` +
    `high-risk operations still require the user), ` +
    `or whether you, the calling AI, should co-pilot it yourself with \`--driver external\` (see \`mira autopilot guide\`). ` +
    `Execute \`${command}\` (adding \`--driver external\` for the co-pilot option) only if the user agrees.`;
  return { message, command };
}
