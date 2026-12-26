#!/usr/bin/env bun
import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

interface CliOptions {
  readonly sinceMs?: number;
  readonly sinceRaw?: string;
  readonly project?: string;
  readonly dbPath: string;
  readonly json: boolean;
}

interface PersistedSessionDoc {
  readonly id: string;
  readonly cwd?: string;
  readonly title?: string;
  readonly parentSessionId?: string;
  readonly createdAt?: number;
  readonly lastActiveAt?: number;
  readonly teamMode?: boolean;
  readonly worktree?: {
    readonly repoRoot?: string;
    readonly branch?: string;
  };
  readonly metadata?: {
    readonly issueNumbers?: readonly number[];
    readonly sources?: ReadonlyArray<{
      readonly kind?: string;
      readonly repo?: string;
      readonly number?: number;
    }>;
    readonly pullRequest?: {
      readonly number?: number;
      readonly url?: string;
      readonly state?: string;
      readonly updatedAt?: number;
    };
    readonly pullRequests?: ReadonlyArray<{
      readonly number?: number;
      readonly url?: string;
      readonly state?: string;
      readonly updatedAt?: number;
    }>;
  };
}

interface PersistedUsageDoc {
  readonly totalInputTokens?: number;
  readonly totalOutputTokens?: number;
  readonly totalCacheReadTokens?: number;
  readonly totalCacheWriteTokens?: number;
  readonly totalReasoningTokens?: number;
  readonly totalCost?: number;
}

interface TeamTimelineStoredEvent {
  readonly at: number;
  readonly kind: string;
  readonly from?: string;
  readonly to?: string;
  readonly summary?: string;
  readonly ref?: string;
}

interface AgentRow {
  readonly id: string;
  readonly name: string;
  readonly parent_session_id: string;
  readonly child_session_id: string | null;
  readonly role: string;
  readonly status: string;
  readonly assignment: string;
  readonly tokens: number;
  readonly cost: number;
  readonly continuation_count: number;
  readonly started_at: number;
  readonly ended_at: number | null;
}

export interface RootSessionTeamMetrics {
  readonly rootSessionId: string;
  readonly title: string;
  readonly projectPath: string;
  readonly issueNumbers: readonly number[];
  readonly issueCount: number;
  readonly firstDispatchAt: number;
  readonly lastActivityAt: number;
  readonly agentCount: number;
  readonly leadTurns: number;
  readonly leadTurnsPerIssue: number;
  readonly peerRoutedCount: number;
  readonly leadWakeAuthorCount: number;
  readonly leadRelayedFixes: number;
  readonly leadRelayedFixesPerIssue: number;
  readonly coldRedispatches: number;
  readonly coldRedispatchRate: number;
  readonly avgAssignmentChars: number;
  readonly prUrls: readonly string[];
  readonly dispatchToPrMs: number | null;
  readonly totalTokens: number;
  readonly tokensPerIssue: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly totalCost: number;
  readonly costPerIssue: number;
  readonly directFixCount: number;
  readonly directRecheckCount: number;
  readonly directEscalateCount: number;
  readonly directFixEscalationRate: number | null;
}

export interface TeamMetricsReport {
  readonly generatedAt: string;
  readonly dbPath: string;
  readonly filters: {
    readonly since: string | null;
    readonly sinceMs: number | null;
    readonly project: string | null;
  };
  readonly summary: {
    readonly rootSessionCount: number;
    readonly boundIssueSessionCount: number;
    readonly totalEffectiveIssues: number;
    readonly totalBoundIssues: number;
    readonly totalDispatches: number;
    readonly leadTurnsPerIssue: number;
    readonly leadTurnsPerSession: number;
    readonly leadRelayedFixesTotal: number;
    readonly leadRelayedFixesPerIssue: number;
    readonly peerRoutedTotal: number;
    readonly leadWakeAuthorTotal: number;
    readonly coldRedispatchesTotal: number;
    readonly coldRedispatchRate: number;
    readonly avgAssignmentChars: number;
    readonly medianAssignmentChars: number;
    readonly sessionsWithPrCount: number;
    readonly avgDispatchToPrMs: number | null;
    readonly medianDispatchToPrMs: number | null;
    readonly totalTokens: number;
    readonly tokensPerIssue: number;
    readonly totalCost: number;
    readonly costPerIssue: number;
    readonly directFixTotal: number;
    readonly directRecheckTotal: number;
    readonly directEscalateTotal: number;
    readonly directFixEscalationRate: number | null;
  };
  readonly sessions: readonly RootSessionTeamMetrics[];
}

const NON_AUTHOR_ROLES = new Set([
  "scout",
  "reviewer",
  "reviewer-claude",
  "security-reviewer",
  "qa",
  "browser",
]);

function defaultSqlitePath(): string {
  if (process.env.MIRA_STORE_PATH?.trim()) {
    return path.resolve(process.env.MIRA_STORE_PATH.trim());
  }
  const home = process.env.MIRA_HOME?.trim()
    ? path.resolve(process.env.MIRA_HOME.trim())
    : path.join(os.homedir(), ".mira");
  return path.join(home, "state.sqlite");
}

function parseSince(raw: string): number {
  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) {
    const n = Number(trimmed);
    return trimmed.length <= 10 ? n * 1000 : n;
  }
  const parsed = Date.parse(trimmed);
  if (Number.isNaN(parsed)) {
    throw new Error(`Invalid --since value: "${raw}" (expected ISO date/time or epoch ms)`);
  }
  return parsed;
}

function parseArgs(argv: readonly string[]): CliOptions {
  let sinceMs: number | undefined;
  let sinceRaw: string | undefined;
  let project: string | undefined;
  let dbPath = defaultSqlitePath();
  let json = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") {
      json = true;
    } else if (arg === "--since") {
      const val = argv[i + 1];
      if (!val) throw new Error("--since requires a value");
      sinceRaw = val;
      sinceMs = parseSince(val);
      i += 1;
    } else if (arg?.startsWith("--since=")) {
      sinceRaw = arg.slice("--since=".length);
      sinceMs = parseSince(sinceRaw);
    } else if (arg === "--project") {
      const val = argv[i + 1];
      if (!val) throw new Error("--project requires a value");
      project = val;
      i += 1;
    } else if (arg?.startsWith("--project=")) {
      project = arg.slice("--project=".length);
    } else if (arg === "--db") {
      const val = argv[i + 1];
      if (!val) throw new Error("--db requires a value");
      dbPath = path.resolve(val);
      i += 1;
    } else if (arg?.startsWith("--db=")) {
      dbPath = path.resolve(arg.slice("--db=".length));
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: bun run team:metrics [--since <date|ms>] [--project <path|name>] [--db <sqlite>] [--json]",
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown flag: ${arg}`);
    }
  }

  return { sinceMs, sinceRaw, project, dbPath, json };
}

export function normalizeAgentRetryBaseName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/(?:[-_#\s]+(?:v?\d+|retry|重试))$/u, "")
    .trim();
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid] ?? null;
  const left = sorted[mid - 1] ?? 0;
  const right = sorted[mid] ?? 0;
  return (left + right) / 2;
}

function round(n: number, digits = 2): number {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

function formatDuration(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return "N/A";
  const sec = Math.round(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const remSec = sec % 60;
  if (min < 60) return `${min}m${remSec > 0 ? `${remSec}s` : ""}`;
  const hr = Math.floor(min / 60);
  const remMin = min % 60;
  return `${hr}h${remMin}m`;
}

function matchesProjectFilter(projectPath: string, cwd: string | undefined, filter: string): boolean {
  const trimmed = filter.trim();
  if (!trimmed) return true;
  const maybeResolved =
    trimmed.includes("/") || trimmed.startsWith(".") ? path.resolve(trimmed) : undefined;
  const candidates = [projectPath, cwd].filter((v): v is string => Boolean(v));
  const needleLower = trimmed.toLowerCase();
  for (const c of candidates) {
    const resolved = path.resolve(c);
    if (maybeResolved && (resolved === maybeResolved || resolved.startsWith(`${maybeResolved}/`))) {
      return true;
    }
    if (
      path.basename(resolved).toLowerCase() === needleLower ||
      resolved.toLowerCase().includes(needleLower)
    ) {
      return true;
    }
  }
  return false;
}

function isNonAuthorRole(role: string): boolean {
  const r = role.trim().toLowerCase();
  return (
    NON_AUTHOR_ROLES.has(r) ||
    r.startsWith("reviewer-") ||
    r.startsWith("security-reviewer-") ||
    r.startsWith("qa-") ||
    r.startsWith("scout-")
  );
}

export function collectTeamMetrics(opts: CliOptions): TeamMetricsReport {
  if (!fs.existsSync(opts.dbPath)) {
    throw new Error(`SQLite database not found at ${opts.dbPath}`);
  }
  const db = new Database(opts.dbPath, { readonly: true });

  try {
    const sessionsById = new Map<string, PersistedSessionDoc>();
    const sessionRows = db
      .query<{ key: string; value_json: string }, []>(
        "SELECT key, value_json FROM kv_entries WHERE key >= 'session:' AND key < 'session;'",
      )
      .all();
    for (const row of sessionRows) {
      try {
        const doc = JSON.parse(row.value_json) as PersistedSessionDoc;
        const id = doc.id || row.key.slice("session:".length);
        sessionsById.set(id, doc);
      } catch {
        // Ignore malformed legacy rows
      }
    }

    const usageBySessionId = new Map<string, PersistedUsageDoc>();
    const usageRows = db
      .query<{ key: string; value_json: string }, []>(
        "SELECT key, value_json FROM kv_entries WHERE key >= 'status.usage:' AND key < 'status.usage;'",
      )
      .all();
    for (const row of usageRows) {
      try {
        const sid = row.key.slice("status.usage:".length);
        usageBySessionId.set(sid, JSON.parse(row.value_json) as PersistedUsageDoc);
      } catch {
        // Ignore malformed usage entry
      }
    }

    const teamEventsByRoot = new Map<string, readonly TeamTimelineStoredEvent[]>();
    const teamEventRows = db
      .query<{ key: string; value_json: string }, []>(
        "SELECT key, value_json FROM kv_entries WHERE key >= 'team_events:' AND key < 'team_events;'",
      )
      .all();
    for (const row of teamEventRows) {
      try {
        const rootId = row.key.slice("team_events:".length);
        const parsed = JSON.parse(row.value_json);
        if (Array.isArray(parsed)) {
          teamEventsByRoot.set(rootId, parsed as TeamTimelineStoredEvent[]);
        }
      } catch {
        // Ignore malformed event ring buffer
      }
    }

    const allAgents = db
      .query<AgentRow, []>(
        `SELECT id, name, parent_session_id, child_session_id, role, status, assignment,
                tokens, cost, continuation_count, started_at, ended_at
         FROM agents
         ORDER BY started_at ASC`,
      )
      .all();

    const childToParent = new Map<string, string>();
    for (const [sid, doc] of sessionsById) {
      if (doc.parentSessionId) {
        childToParent.set(sid, doc.parentSessionId);
      }
    }
    for (const ag of allAgents) {
      if (ag.child_session_id) {
        childToParent.set(ag.child_session_id, ag.parent_session_id);
      }
    }

    const resolveRoot = (sid: string): string => {
      let cur = sid;
      const visited = new Set<string>();
      while (!visited.has(cur)) {
        visited.add(cur);
        const parent = childToParent.get(cur);
        if (!parent || parent === cur) break;
        cur = parent;
      }
      return cur;
    };

    const agentsByRoot = new Map<string, AgentRow[]>();
    for (const ag of allAgents) {
      const rootId = resolveRoot(ag.parent_session_id);
      const list = agentsByRoot.get(rootId);
      if (list) {
        list.push(ag);
      } else {
        agentsByRoot.set(rootId, [ag]);
      }
    }

    // Prepared statements for per-session queries
    const stmtTurnEnds = db.query<{ cnt: number }, [string, number]>(
      `SELECT count(*) AS cnt
       FROM event_log
       WHERE stream_id = ?
         AND timestamp >= ?
         AND type = 'session.event'
         AND json_extract(payload_json, '$.event.type') = 'turn.end'`,
    );

    const stmtInboxPeerRouted = db.query<{ id: string }, [string]>(
      `SELECT id
       FROM session_inbox
       WHERE session_id = ?
         AND kind = 'agent.message'
         AND json_extract(payload_json, '$.interceptedPeerWrite') = 1`,
    );

    const stmtPromptPeerRouted = db.query<{ payload_json: string }, [string]>(
      `SELECT payload_json
       FROM event_log
       WHERE stream_id = ?
         AND type = 'session.user_prompt'
         AND payload_json LIKE '%interceptedPeerWrite%'`,
    );

    const stmtLeadAgentWrites = db.query<{ tpath: string | null }, [string, number]>(
      `SELECT json_extract(payload_json, '$.event.input.path') AS tpath
       FROM event_log
       WHERE stream_id = ?
         AND timestamp >= ?
         AND type = 'session.event'
         AND json_extract(payload_json, '$.event.type') = 'tool.start'
         AND json_extract(payload_json, '$.event.name') = 'write'
         AND json_extract(payload_json, '$.event.input.path') LIKE 'agent://%'`,
    );

    const stmtPrEvents = db.query<{ timestamp: number; payload_json: string }, [string, number]>(
      `SELECT timestamp, payload_json
       FROM event_log
       WHERE stream_id = ?
         AND timestamp >= ?
         AND payload_json LIKE '%/pull/%'
       ORDER BY timestamp ASC`,
    );

    const stmtEventUsage = db.query<
      {
        inTok: number | null;
        outTok: number | null;
        crTok: number | null;
        cwTok: number | null;
        cost: number | null;
        cnt: number;
      },
      [string]
    >(
      `SELECT
         sum(COALESCE(json_extract(payload_json, '$.event.tokens.inputTokens'), 0)) AS inTok,
         sum(COALESCE(json_extract(payload_json, '$.event.tokens.outputTokens'), 0)) AS outTok,
         sum(COALESCE(json_extract(payload_json, '$.event.tokens.cacheReadTokens'), 0)) AS crTok,
         sum(COALESCE(json_extract(payload_json, '$.event.tokens.cacheWriteTokens'), 0)) AS cwTok,
         sum(COALESCE(json_extract(payload_json, '$.event.cost'), 0)) AS cost,
         count(*) AS cnt
       FROM event_log
       WHERE stream_id = ?
         AND type = 'session.event'
         AND json_extract(payload_json, '$.event.type') = 'usage'`,
    );

    const sessionMetrics: RootSessionTeamMetrics[] = [];
    const allAssignmentLengths: number[] = [];

    for (const [rootId, treeAgents] of agentsByRoot) {
      if (treeAgents.length === 0) continue;
      const rootDoc = sessionsById.get(rootId);
      const firstDispatchAt = treeAgents.reduce(
        (min, a) => (a.started_at < min ? a.started_at : min),
        treeAgents[0]!.started_at,
      );
      const lastAgentAt = treeAgents.reduce((max, a) => {
        const end = a.ended_at ?? a.started_at;
        return end > max ? end : max;
      }, firstDispatchAt);
      const lastActivityAt = Math.max(rootDoc?.lastActiveAt ?? 0, lastAgentAt);

      if (opts.sinceMs !== undefined && firstDispatchAt < opts.sinceMs) {
        continue;
      }

      const projectPath = rootDoc?.worktree?.repoRoot ?? rootDoc?.cwd ?? "";
      if (opts.project && !matchesProjectFilter(projectPath, rootDoc?.cwd, opts.project)) {
        continue;
      }

      // Issue bindings
      const issueSet = new Set<number>();
      for (const n of rootDoc?.metadata?.issueNumbers ?? []) {
        if (typeof n === "number" && Number.isFinite(n) && n > 0) issueSet.add(n);
      }
      for (const src of rootDoc?.metadata?.sources ?? []) {
        if (
          src?.kind === "github-issue" &&
          typeof src.number === "number" &&
          Number.isFinite(src.number) &&
          src.number > 0
        ) {
          issueSet.add(src.number);
        }
      }
      const issueNumbers = [...issueSet].sort((a, b) => a - b);
      const issueCount = Math.max(1, issueNumbers.length);

      // 1. Lead assistant turns during team mode
      const leadTurns = stmtTurnEnds.get(rootId, firstDispatchAt)?.cnt ?? 0;

      // 2. Relayed fixes: peer_routed + lead manually waking author
      const peerRoutedIds = new Set<string>();
      for (const row of stmtInboxPeerRouted.all(rootId)) {
        peerRoutedIds.add(row.id);
      }
      for (const row of stmtPromptPeerRouted.all(rootId)) {
        try {
          const payload = JSON.parse(row.payload_json) as {
            inboxMeta?: {
              items?: ReadonlyArray<{ id?: string; payload?: { interceptedPeerWrite?: boolean } }>;
            };
          };
          for (const item of payload.inboxMeta?.items ?? []) {
            if (item?.payload?.interceptedPeerWrite && item.id) {
              peerRoutedIds.add(item.id);
            }
          }
        } catch {
          // Ignore malformed event
        }
      }
      const storedEvents = teamEventsByRoot.get(rootId) ?? [];
      const ringPeerRouted = storedEvents.filter((e) => e.kind === "peer_routed").length;
      const peerRoutedCount = Math.max(peerRoutedIds.size, ringPeerRouted);

      const agentByRef = new Map<string, AgentRow>();
      for (const ag of treeAgents) {
        agentByRef.set(ag.id.toLowerCase(), ag);
        agentByRef.set(ag.name.toLowerCase(), ag);
        if (ag.child_session_id) {
          agentByRef.set(ag.child_session_id.toLowerCase(), ag);
        }
      }

      let leadWakeAuthorCount = 0;
      for (const row of stmtLeadAgentWrites.all(rootId, firstDispatchAt)) {
        const rawPath = (row.tpath ?? "").trim();
        if (!rawPath.toLowerCase().startsWith("agent://")) continue;
        const rest = rawPath.slice("agent://".length);
        const slashIdx = rest.indexOf("/");
        const target = (slashIdx >= 0 ? rest.slice(0, slashIdx) : rest).trim();
        const endpoint = slashIdx >= 0 ? rest.slice(slashIdx + 1).trim().toLowerCase() : "";
        const targetLower = target.toLowerCase();
        if (!targetLower || targetLower === "lead" || targetLower === "parent" || targetLower === "list") {
          continue;
        }
        if (endpoint === "fix") continue;
        const matched = agentByRef.get(targetLower);
        if (matched && isNonAuthorRole(matched.role)) {
          continue;
        }
        leadWakeAuthorCount += 1;
      }
      const leadRelayedFixes = peerRoutedCount + leadWakeAuthorCount;

      // 3. Cold redispatch rate & 4. Assignment length
      const seenRoleNames = new Set<string>();
      let coldRedispatches = 0;
      let assignmentCharSum = 0;
      for (const ag of treeAgents) {
        const len = ag.assignment.length;
        assignmentCharSum += len;
        allAssignmentLengths.push(len);
        const key = `${ag.role.trim().toLowerCase()}::${normalizeAgentRetryBaseName(ag.name)}`;
        if (seenRoleNames.has(key)) {
          coldRedispatches += 1;
        } else {
          seenRoleNames.add(key);
        }
      }

      // 5. Dispatch -> PR creation duration
      const prUrlSet = new Set<string>();
      const metadataPrs = [
        ...(rootDoc?.metadata?.pullRequests ?? []),
        ...(rootDoc?.metadata?.pullRequest ? [rootDoc.metadata.pullRequest] : []),
      ];
      for (const pr of metadataPrs) {
        if (pr?.url) prUrlSet.add(pr.url);
      }

      const treeSessionIds = [
        rootId,
        ...treeAgents
          .map((a) => a.child_session_id)
          .filter((sid): sid is string => Boolean(sid)),
      ];
      const prUrlRegex = /https:\/\/github\.com\/[^/\s"']+\/[^/\s"']+\/pull\/\d+/g;
      let earliestPrAt: number | null = null;

      for (const sid of treeSessionIds) {
        for (const ev of stmtPrEvents.all(sid, firstDispatchAt)) {
          // Only match PR URLs created via gh pr create / github_issue_pr or matching session's bound PRs
          const matches = ev.payload_json.match(prUrlRegex);
          if (!matches) continue;
          const isBoundMatch =
            prUrlSet.size > 0 && matches.some((u) => prUrlSet.has(u));
          const isGhPrCreate =
            ev.payload_json.includes("gh pr create") ||
            ev.payload_json.includes("github_issue_pr") ||
            ev.payload_json.includes('"pullRequest"');
          if (isBoundMatch || (prUrlSet.size === 0 && isGhPrCreate)) {
            for (const u of matches) prUrlSet.add(u);
            if (earliestPrAt === null || ev.timestamp < earliestPrAt) {
              earliestPrAt = ev.timestamp;
            }
          }
        }
      }

      if (earliestPrAt === null) {
        for (const pr of metadataPrs) {
          if (
            (pr?.state === "open" || pr?.state === "draft") &&
            typeof pr.updatedAt === "number" &&
            pr.updatedAt > firstDispatchAt
          ) {
            if (earliestPrAt === null || pr.updatedAt < earliestPrAt) {
              earliestPrAt = pr.updatedAt;
            }
          }
        }
      }

      const dispatchToPrMs =
        earliestPrAt !== null && earliestPrAt > firstDispatchAt
          ? earliestPrAt - firstDispatchAt
          : null;

      // 6. Token & Cost usage across root + child sessions
      let inputTokens = 0;
      let outputTokens = 0;
      let cacheReadTokens = 0;
      let cacheWriteTokens = 0;
      let totalTokens = 0;
      let totalCost = 0;

      const sumSessionUsage = (sid: string, fallbackAgent?: AgentRow) => {
        const snap = usageBySessionId.get(sid);
        if (snap) {
          const inT = snap.totalInputTokens ?? 0;
          const outT = snap.totalOutputTokens ?? 0;
          const crT = snap.totalCacheReadTokens ?? 0;
          const cwT = snap.totalCacheWriteTokens ?? 0;
          const subTotal = inT + outT + crT + cwT;
          if (subTotal > 0 || (snap.totalCost ?? 0) > 0) {
            inputTokens += inT;
            outputTokens += outT;
            cacheReadTokens += crT;
            cacheWriteTokens += cwT;
            totalTokens += subTotal;
            totalCost += snap.totalCost ?? 0;
            return;
          }
        }
        const evUsage = stmtEventUsage.get(sid);
        if (evUsage && evUsage.cnt > 0) {
          const inT = evUsage.inTok ?? 0;
          const outT = evUsage.outTok ?? 0;
          const crT = evUsage.crTok ?? 0;
          const cwT = evUsage.cwTok ?? 0;
          inputTokens += inT;
          outputTokens += outT;
          cacheReadTokens += crT;
          cacheWriteTokens += cwT;
          totalTokens += inT + outT + crT + cwT;
          totalCost += evUsage.cost ?? 0;
          return;
        }
        if (fallbackAgent) {
          totalTokens += fallbackAgent.tokens ?? 0;
          totalCost += fallbackAgent.cost ?? 0;
        }
      };

      sumSessionUsage(rootId);
      const countedChildSessions = new Set<string>([rootId]);
      for (const ag of treeAgents) {
        if (ag.child_session_id && !countedChildSessions.has(ag.child_session_id)) {
          countedChildSessions.add(ag.child_session_id);
          sumSessionUsage(ag.child_session_id, ag);
        } else if (!ag.child_session_id) {
          totalTokens += ag.tokens ?? 0;
          totalCost += ag.cost ?? 0;
        }
      }

      // 7. Direct fix escalation rate from team_events:<rootId>
      const directFixCount = storedEvents.filter((e) => e.kind === "fix").length;
      const directRecheckCount = storedEvents.filter((e) => e.kind === "recheck").length;
      const directEscalateCount = storedEvents.filter((e) => e.kind === "escalate").length;
      const directFixEscalationRate =
        directFixCount > 0
          ? round(directEscalateCount / directFixCount, 4)
          : directEscalateCount > 0
            ? 1
            : null;

      sessionMetrics.push({
        rootSessionId: rootId,
        title: rootDoc?.title ?? "(untitled)",
        projectPath,
        issueNumbers,
        issueCount,
        firstDispatchAt,
        lastActivityAt,
        agentCount: treeAgents.length,
        leadTurns,
        leadTurnsPerIssue: round(leadTurns / issueCount, 2),
        peerRoutedCount,
        leadWakeAuthorCount,
        leadRelayedFixes,
        leadRelayedFixesPerIssue: round(leadRelayedFixes / issueCount, 2),
        coldRedispatches,
        coldRedispatchRate: round(coldRedispatches / treeAgents.length, 4),
        avgAssignmentChars: Math.round(assignmentCharSum / treeAgents.length),
        prUrls: [...prUrlSet],
        dispatchToPrMs,
        totalTokens,
        tokensPerIssue: Math.round(totalTokens / issueCount),
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        totalCost: round(totalCost, 4),
        costPerIssue: round(totalCost / issueCount, 4),
        directFixCount,
        directRecheckCount,
        directEscalateCount,
        directFixEscalationRate,
      });
    }

    sessionMetrics.sort((a, b) => a.firstDispatchAt - b.firstDispatchAt);

    const rootSessionCount = sessionMetrics.length;
    const boundIssueSessions = sessionMetrics.filter((s) => s.issueNumbers.length > 0);
    const totalEffectiveIssues = sessionMetrics.reduce((acc, s) => acc + s.issueCount, 0);
    const totalBoundIssues = boundIssueSessions.reduce((acc, s) => acc + s.issueNumbers.length, 0);
    const totalDispatches = sessionMetrics.reduce((acc, s) => acc + s.agentCount, 0);
    const totalLeadTurns = sessionMetrics.reduce((acc, s) => acc + s.leadTurns, 0);
    const peerRoutedTotal = sessionMetrics.reduce((acc, s) => acc + s.peerRoutedCount, 0);
    const leadWakeAuthorTotal = sessionMetrics.reduce((acc, s) => acc + s.leadWakeAuthorCount, 0);
    const leadRelayedFixesTotal = peerRoutedTotal + leadWakeAuthorTotal;
    const coldRedispatchesTotal = sessionMetrics.reduce((acc, s) => acc + s.coldRedispatches, 0);
    const prDurations = sessionMetrics
      .map((s) => s.dispatchToPrMs)
      .filter((d): d is number => d !== null);
    const totalTokensAll = sessionMetrics.reduce((acc, s) => acc + s.totalTokens, 0);
    const totalCostAll = sessionMetrics.reduce((acc, s) => acc + s.totalCost, 0);
    const directFixTotal = sessionMetrics.reduce((acc, s) => acc + s.directFixCount, 0);
    const directRecheckTotal = sessionMetrics.reduce((acc, s) => acc + s.directRecheckCount, 0);
    const directEscalateTotal = sessionMetrics.reduce((acc, s) => acc + s.directEscalateCount, 0);

    return {
      generatedAt: new Date().toISOString(),
      dbPath: opts.dbPath,
      filters: {
        since: opts.sinceRaw ?? null,
        sinceMs: opts.sinceMs ?? null,
        project: opts.project ?? null,
      },
      summary: {
        rootSessionCount,
        boundIssueSessionCount: boundIssueSessions.length,
        totalEffectiveIssues,
        totalBoundIssues,
        totalDispatches,
        leadTurnsPerIssue:
          totalEffectiveIssues > 0 ? round(totalLeadTurns / totalEffectiveIssues, 2) : 0,
        leadTurnsPerSession:
          rootSessionCount > 0 ? round(totalLeadTurns / rootSessionCount, 2) : 0,
        leadRelayedFixesTotal,
        leadRelayedFixesPerIssue:
          totalEffectiveIssues > 0 ? round(leadRelayedFixesTotal / totalEffectiveIssues, 2) : 0,
        peerRoutedTotal,
        leadWakeAuthorTotal,
        coldRedispatchesTotal,
        coldRedispatchRate:
          totalDispatches > 0 ? round(coldRedispatchesTotal / totalDispatches, 4) : 0,
        avgAssignmentChars:
          allAssignmentLengths.length > 0
            ? Math.round(
                allAssignmentLengths.reduce((a, b) => a + b, 0) / allAssignmentLengths.length,
              )
            : 0,
        medianAssignmentChars: Math.round(median(allAssignmentLengths) ?? 0),
        sessionsWithPrCount: prDurations.length,
        avgDispatchToPrMs:
          prDurations.length > 0
            ? Math.round(prDurations.reduce((a, b) => a + b, 0) / prDurations.length)
            : null,
        medianDispatchToPrMs:
          prDurations.length > 0 ? Math.round(median(prDurations) ?? 0) : null,
        totalTokens: totalTokensAll,
        tokensPerIssue:
          totalEffectiveIssues > 0 ? Math.round(totalTokensAll / totalEffectiveIssues) : 0,
        totalCost: round(totalCostAll, 4),
        costPerIssue:
          totalEffectiveIssues > 0 ? round(totalCostAll / totalEffectiveIssues, 4) : 0,
        directFixTotal,
        directRecheckTotal,
        directEscalateTotal,
        directFixEscalationRate:
          directFixTotal > 0
            ? round(directEscalateTotal / directFixTotal, 4)
            : directEscalateTotal > 0
              ? 1
              : null,
      },
      sessions: sessionMetrics,
    };
  } finally {
    db.close();
  }
}

function printHumanReport(report: TeamMetricsReport): void {
  const s = report.summary;
  console.log("=== Team Mode Metrics Summary ===");
  console.log(`Database:                  ${report.dbPath}`);
  if (report.filters.since || report.filters.project) {
    console.log(
      `Filters:                   since=${report.filters.since ?? "*"} project=${report.filters.project ?? "*"}`,
    );
  }
  console.log(
    `Team root sessions:        ${s.rootSessionCount} (effective issues: ${s.totalEffectiveIssues}, bound issues: ${s.totalBoundIssues}, dispatches: ${s.totalDispatches})`,
  );
  console.log(`1. Lead turns / Issue:     ${s.leadTurnsPerIssue} (${s.leadTurnsPerSession} / session)`);
  console.log(
    `2. Lead-relayed fixes:     ${s.leadRelayedFixesPerIssue} / Issue (total ${s.leadRelayedFixesTotal}: peer_routed=${s.peerRoutedTotal}, lead_wake_author=${s.leadWakeAuthorTotal})`,
  );
  console.log(
    `3. Cold redispatch rate:   ${(s.coldRedispatchRate * 100).toFixed(1)}% (${s.coldRedispatchesTotal}/${s.totalDispatches})`,
  );
  console.log(
    `4. Avg assignment length:  ${s.avgAssignmentChars} chars (median ${s.medianAssignmentChars})`,
  );
  console.log(
    `5. Dispatch -> PR time:    avg ${formatDuration(s.avgDispatchToPrMs)}, median ${formatDuration(s.medianDispatchToPrMs)} (n=${s.sessionsWithPrCount})`,
  );
  console.log(
    `6. Tokens / Issue:         ${s.tokensPerIssue.toLocaleString("en-US")} (cost $${s.costPerIssue.toFixed(4)} / Issue)`,
  );
  console.log(
    `7. Direct-fix escalation:  ${s.directFixEscalationRate === null ? "N/A" : `${(s.directFixEscalationRate * 100).toFixed(1)}%`} (escalate=${s.directEscalateTotal}, fix=${s.directFixTotal}, recheck=${s.directRecheckTotal})`,
  );

  if (report.sessions.length > 0) {
    console.log("\n=== Per Root Session ===");
    console.log(
      "Session     Issues        Agents  Turns/I  Relay  Cold%   Assign  ToPR     Tokens/I      Fix/Esc  Project",
    );
    for (const row of report.sessions) {
      const idShort = row.rootSessionId.slice(0, 10);
      const issuesLabel =
        row.issueNumbers.length > 0
          ? row.issueNumbers.map((n) => `#${n}`).join(",")
          : "-";
      const coldPct = `${(row.coldRedispatchRate * 100).toFixed(0)}%`;
      const fixEsc =
        row.directFixCount > 0 || row.directEscalateCount > 0
          ? `${row.directFixCount}/${row.directEscalateCount}`
          : "-";
      const proj = row.projectPath ? path.basename(row.projectPath) : "-";
      console.log(
        `${idShort.padEnd(11)} ${issuesLabel.slice(0, 12).padEnd(13)} ${String(row.agentCount).padStart(6)}  ${String(row.leadTurnsPerIssue).padStart(7)}  ${String(row.leadRelayedFixes).padStart(5)}  ${coldPct.padStart(5)}  ${String(row.avgAssignmentChars).padStart(6)}  ${formatDuration(row.dispatchToPrMs).padStart(7)}  ${row.tokensPerIssue.toLocaleString("en-US").padStart(12)}  ${fixEsc.padStart(7)}  ${proj}`,
      );
    }
  }
}

if (import.meta.main) {
  const opts = parseArgs(process.argv.slice(2));
  const report = collectTeamMetrics(opts);
  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    printHumanReport(report);
  }
}
