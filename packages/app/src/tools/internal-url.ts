import { execFile } from "node:child_process";
import * as path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
import type { Kernel } from "@mira/kernel";
import type {
  AgentDirectFixItem,
  AgentDirectFixRoundSummary,
  AgentDirectFixSeverity,
  AgentRecord,
  StoredEvent,
} from "@mira/store-api";
import {
  TOOL_URL_SCHEME_POINT,
  type ToolContext,
  type ToolResult,
  type VirtualUrlSchemeHandler,
  type VirtualUrlTextSnapshot,
} from "@mira/tool-api";
import {
  AGENT_DIFF_MAX_TOTAL_LINES,
  extractOffLimitsPatterns,
  inspectSanitizedAgentDiff,
  isAgentIsolationInfo,
  loadAgentDiffSnapshot,
  matchesOffLimitsPattern,
  splitAndSanitizeUnifiedDiff,
  type SanitizedAgentDiffInspection,
} from "../agent-isolation.ts";
import { isAgentCompleted, type AgentService } from "../agent-service.ts";
import { isEnglishUiLanguage, type MiraConfigStore } from "../mira-config.ts";
import type { SessionInboxService } from "../session-inbox.ts";
import type { SessionService, SessionSummary } from "../session-service.ts";
import { isSecretFilePath } from "../tool-permissions.ts";
import { appendTeamStoredEvent } from "../team-events.ts";
import type { TeamModeService } from "../team-mode-service.ts";
import type { BashJobManager } from "./bash-tool.ts";
import { computeContentTag, formatHashLine } from "./hashline.ts";
import { parseInternalUrl } from "./internal-url-parse.ts";
import { defaultOutputSpillStore } from "./spill-store.ts";

export const INTERNAL_URL_HANDLER_POINT = "internal.url.handler";

export interface InternalUrlHandler {
  readonly scheme: string;
  read(
    url: string,
    ctx?: ToolContext,
  ): Promise<ToolResult> | ToolResult;
  write?(
    url: string,
    content: string,
    ctx?: ToolContext,
  ): Promise<ToolResult> | ToolResult;
}

function getAllSchemeHandlers(
  kernel?: Kernel,
): readonly (VirtualUrlSchemeHandler | InternalUrlHandler)[] {
  if (!kernel) return [];
  const modern = kernel.contributions.getAll<VirtualUrlSchemeHandler>(
    TOOL_URL_SCHEME_POINT,
  );
  const legacy = kernel.contributions.getAll<InternalUrlHandler>(
    INTERNAL_URL_HANDLER_POINT,
  );
  return [...modern, ...legacy];
}

export function listRegisteredUrlSchemes(kernel?: Kernel): readonly {
  readonly scheme: string;
  readonly description?: string;
  readonly writable: boolean;
  readonly source: "core" | "plugin";
}[] {
  const builtins: {
    readonly scheme: string;
    readonly description: string;
    readonly writable: boolean;
    readonly source: "core";
  }[] = [
    {
      scheme: "local",
      description: "Workspace-relative file alias (local://path)",
      writable: false,
      source: "core",
    },
    {
      scheme: "git",
      description: "Read-only Git queries (git://status, diff, log, branches, show/<ref>:<path>)",
      writable: false,
      source: "core",
    },
    {
      scheme: "proc",
      description: "Background bash jobs, agents, and spilled outputs (proc://list, proc://<id>, proc://spill/<id>)",
      writable: true,
      source: "core",
    },
    {
      scheme: "agent",
      description: "Subagent status, brief, yield, pre-apply diff/files, peer direct-fix, and lead-routed messaging (agent://<name>/{assignment,yield,diff,files,fix})",
      writable: true,
      source: "core",
    },
    {
      scheme: "team",
      description: "Session-scoped team plan, roles, sizing, guard/policy state, merge rigor readiness, and collaboration timeline (team://plan, team://roles, team://sizing, team://guard, team://rigor, team://timeline)",
      writable: true,
      source: "core",
    },
    {
      scheme: "contract",
      description: "Versioned team interface contracts declared in team://plan (contract://<id>[@<version>])",
      writable: false,
      source: "core",
    },
    {
      scheme: "session",
      description: "Cross-session search and transcript reader (session://search/<q>, session://<id>)",
      writable: false,
      source: "core",
    },
    {
      scheme: "history",
      description: "Subagent conversation transcript (history://<id>)",
      writable: false,
      source: "core",
    },
  ];

  const seen = new Set<string>();
  const contributed: {
    readonly scheme: string;
    readonly description?: string;
    readonly writable: boolean;
    readonly source: "plugin";
  }[] = [];

  for (const h of getAllSchemeHandlers(kernel)) {
    const s = h.scheme.trim().toLowerCase();
    if (!s || seen.has(s)) continue;
    seen.add(s);
    const desc = "description" in h ? h.description : undefined;
    contributed.push({
      scheme: s,
      ...(desc ? { description: desc } : {}),
      writable: typeof h.write === "function",
      source: "plugin",
    });
  }

  return [
    ...contributed,
    ...builtins.filter((b) => !seen.has(b.scheme)),
  ];
}

function sliceVirtualLines(
  label: string,
  rawText: string,
  rangeSuffix?: string,
): string {
  const norm = rawText.replace(/\r\n/g, "\n");
  const lines =
    norm.length === 0
      ? []
      : (norm.endsWith("\n") ? norm.slice(0, -1) : norm).split("\n");
  const tag = computeContentTag(rawText);
  if (!rangeSuffix) {
    const shown = lines.slice(0, 500);
    const formatted = shown.map((l, idx) => formatHashLine(idx + 1, l));
    const trunc =
      lines.length > 500
        ? `\n... truncated (showing 1-500 of ${lines.length} lines). Use "${label}:501-${Math.min(lines.length, 1000)}" to read more.`
        : "";
    return `[${label}#${tag}] (${lines.length} lines)\n${formatted.join("\n")}${trunc}`;
  }

  const out: string[] = [`[${label}#${tag}] (${lines.length} lines)`];
  const segments = rangeSuffix.split(",").filter(Boolean);
  for (let i = 0; i < segments.length; i++) {
    if (i > 0) out.push("...");
    const seg = segments[i]!;
    const m = /^(\d*)-(\d*)$/.exec(seg);
    let start = 1;
    let end = lines.length;
    if (m) {
      start = m[1] ? Math.max(1, Number.parseInt(m[1], 10)) : 1;
      end = m[2] ? Math.min(lines.length, Number.parseInt(m[2], 10)) : lines.length;
    } else if (/^\d+$/.test(seg)) {
      start = Math.max(1, Number.parseInt(seg, 10));
      end = Math.min(lines.length, start);
    }
    for (let ln = start; ln <= end; ln++) {
      out.push(formatHashLine(ln, lines[ln - 1] ?? ""));
    }
  }
  return out.join("\n");
}

export { parseInternalUrl };

async function runGitReadOnly(
  cwd: string,
  gitArgs: readonly string[],
  signal?: AbortSignal,
): Promise<ToolResult> {
  try {
    const { stdout } = await execFileAsync("git", gitArgs, {
      cwd,
      encoding: "utf8",
      maxBuffer: 2 * 1024 * 1024,
      signal,
    });
    return {
      content: [{ type: "text", text: stdout.trim() || "(empty)" }],
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      content: [{ type: "text", text: `git:// error: ${msg}` }],
      isError: true,
    };
  }
}

function collectSessionTree(
  agentSvc: AgentService,
  callerSessionId: string,
): { readonly sessionIds: Set<string>; readonly agents: Map<string, AgentRecord> } {
  let rootSessionId = callerSessionId;
  const visitedUp = new Set<string>([rootSessionId]);
  while (true) {
    const parentAgent = agentSvc.getByChildSessionId(rootSessionId);
    if (
      !parentAgent?.parentSessionId ||
      visitedUp.has(parentAgent.parentSessionId)
    ) {
      break;
    }
    rootSessionId = parentAgent.parentSessionId;
    visitedUp.add(rootSessionId);
  }

  const sessionIds = new Set<string>([rootSessionId]);
  const agents = new Map<string, AgentRecord>();
  const queue: string[] = [rootSessionId];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const a of agentSvc.listAgents({ sessionId: cur })) {
      agents.set(a.id, a);
      if (a.childSessionId && !sessionIds.has(a.childSessionId)) {
        sessionIds.add(a.childSessionId);
        queue.push(a.childSessionId);
      }
    }
  }
  return { sessionIds, agents };
}

/** Original brief of an agent: assignment, shared context, and solution space. */
function formatAgentBrief(agent: AgentRecord): string {
  const parts = [`## Original assignment\n${agent.assignment}`];
  if (agent.context?.trim()) parts.push(`## Shared context\n${agent.context}`);
  if (agent.solutionSpace?.trim()) parts.push(`## Solution space\n${agent.solutionSpace}`);
  return parts.join("\n\n");
}

export {
  AGENT_DIFF_MAX_TOTAL_LINES,
  inspectSanitizedAgentDiff,
  type SanitizedAgentDiffInspection,
};

function findAgentInSessionTree(
  agentSvc: AgentService,
  target: string,
  callerSessionId?: string,
  preferredParentId?: string,
): { readonly agent?: AgentRecord; readonly denied: boolean } {
  const key = target.trim();
  if (!key) return { denied: false };
  if (!callerSessionId || callerSessionId === "default") {
    return {
      agent: agentSvc.findAgent(key, preferredParentId),
      denied: false,
    };
  }
  const tree = collectSessionTree(agentSvc, callerSessionId);
  const byId = tree.agents.get(key);
  if (byId) return { agent: byId, denied: false };
  for (const a of tree.agents.values()) {
    if (a.childSessionId === key) return { agent: a, denied: false };
  }
  if (preferredParentId) {
    for (const a of tree.agents.values()) {
      if (a.parentSessionId === preferredParentId && a.name === key) {
        return { agent: a, denied: false };
      }
    }
  }
  for (const a of tree.agents.values()) {
    if (a.name === key) return { agent: a, denied: false };
  }
  // Check if it exists outside the caller's session tree
  const outside = agentSvc.findAgent(key);
  return { denied: Boolean(outside) };
}

function findJobInSessionTree(
  bashMgr: BashJobManager,
  target: string,
  callerSessionId?: string,
  agentSvc?: AgentService,
): { readonly job?: ReturnType<BashJobManager["listJobs"]>[number]; readonly denied: boolean } {
  if (!callerSessionId || callerSessionId === "default") {
    const job = bashMgr.listJobs().find((j) => j.id === target || j.name === target);
    return { job, denied: false };
  }
  const allowedSessions = agentSvc
    ? collectSessionTree(agentSvc, callerSessionId).sessionIds
    : new Set<string>([callerSessionId]);
  const allJobs = bashMgr.listJobs();
  const inTree = allJobs.find(
    (j) =>
      (j.id === target || j.name === target) &&
      (j.sessionId === undefined || allowedSessions.has(j.sessionId)),
  );
  if (inTree) return { job: inTree, denied: false };
  const outside = allJobs.find((j) => j.id === target || j.name === target);
  return { denied: Boolean(outside) };
}

/**
 * Collects only `callerSessionId` and its own descendant agents/child sessions
 * (never walking up to parents or across to siblings). Used for destructive
 * termination (`proc://<id>/kill`) so a subagent can only kill its own subtree.
 */
function collectOwnedSubtree(
  agentSvc: AgentService,
  callerSessionId: string,
): { readonly sessionIds: Set<string>; readonly agents: AgentRecord[] } {
  const agents = agentSvc.collectDescendantAgents(callerSessionId);
  const sessionIds = new Set<string>([callerSessionId]);
  for (const a of agents) {
    if (a.childSessionId) {
      sessionIds.add(a.childSessionId);
    }
  }
  return { sessionIds, agents };
}

function findAgentInOwnedSubtree(
  agentSvc: AgentService,
  target: string,
  callerSessionId?: string,
): { readonly agent?: AgentRecord; readonly denied: boolean } {
  const key = target.trim();
  if (!key) return { denied: false };
  if (!callerSessionId || callerSessionId === "default") {
    return { agent: agentSvc.findAgent(key), denied: false };
  }
  const owned = collectOwnedSubtree(agentSvc, callerSessionId);
  const byId = owned.agents.find((a) => a.id === key);
  if (byId) return { agent: byId, denied: false };
  const byChildSid = owned.agents.find((a) => a.childSessionId === key);
  if (byChildSid) return { agent: byChildSid, denied: false };
  const byDirectName = owned.agents.find(
    (a) => a.parentSessionId === callerSessionId && a.name === key,
  );
  if (byDirectName) return { agent: byDirectName, denied: false };
  const byName = owned.agents.find((a) => a.name === key);
  if (byName) return { agent: byName, denied: false };
  const outside = agentSvc.findAgent(key);
  return { denied: Boolean(outside) };
}

function findJobInOwnedSubtree(
  bashMgr: BashJobManager,
  target: string,
  callerSessionId?: string,
  agentSvc?: AgentService,
): { readonly job?: ReturnType<BashJobManager["listJobs"]>[number]; readonly denied: boolean } {
  if (!callerSessionId || callerSessionId === "default") {
    const job = bashMgr.listJobs().find((j) => j.id === target || j.name === target);
    return { job, denied: false };
  }
  const ownedSessions = agentSvc
    ? collectOwnedSubtree(agentSvc, callerSessionId).sessionIds
    : new Set<string>([callerSessionId]);
  const allJobs = bashMgr.listJobs();
  const inSubtree = allJobs.find(
    (j) =>
      (j.id === target || j.name === target) &&
      j.sessionId !== undefined &&
      ownedSessions.has(j.sessionId),
  );
  if (inSubtree) return { job: inSubtree, denied: false };
  const outside = allJobs.find((j) => j.id === target || j.name === target);
  return { denied: Boolean(outside) };
}

export async function readInternalUrl(
  raw: string,
  ctx?: ToolContext,
  kernel?: Kernel,
  opts?: { full?: boolean },
): Promise<ToolResult | undefined> {
  const parsed = parseInternalUrl(raw);
  if (!parsed) return undefined;

  const { scheme, rest } = parsed;
  const isEn = isEnglishUiLanguage(
    kernel?.services.tryGet<MiraConfigStore>("mira.config.store")?.read().language,
  );

  // Check plugin-contributed handlers (`tool.url.scheme` and `internal.url.handler`) first
  if (kernel) {
    const handlers = getAllSchemeHandlers(kernel);
    const custom = handlers.find((h) => h.scheme.toLowerCase() === scheme);
    if (custom) {
      return await custom.read(raw, ctx);
    }
  }

  const cwd = ctx?.cwd ?? process.cwd();

  if (scheme === "git") {
    const [head, ...tailParts] = rest.split("/");
    const tail = tailParts.join("/");
    switch (head) {
      case "status":
        return runGitReadOnly(cwd, ["status", "--short", "--branch"]);
      case "branches":
        return runGitReadOnly(cwd, ["branch", "-vv"]);
      case "diff":
        return runGitReadOnly(cwd, tail ? ["diff", "--", tail] : ["diff"]);
      case "log":
        return runGitReadOnly(cwd, [
          "log",
          "-n",
          "20",
          "--oneline",
          "--decorate",
        ]);
      case "show":
        if (!tail) {
          return {
            content: [
              {
                type: "text",
                text: isEn
                  ? "Usage: git://show/<ref>:<path>"
                  : "用法：git://show/<ref>:<path>",
              },
            ],
            isError: true,
          };
        }
        {
          // `git://show/<ref>:<path>:1-120[,200-240]` → slice lines like other virtual reads.
          const showRange = /^(.+?:.+?):(\d*-?\d*(?:,\d*-?\d*)*)$/.exec(tail);
          if (showRange && /\d/.test(showRange[2]!)) {
            const result = await runGitReadOnly(cwd, ["show", showRange[1]!]);
            if (result.isError) return result;
            const first = result.content[0];
            const text = first && first.type === "text" ? first.text : "";
            return {
              content: [
                {
                  type: "text",
                  text: sliceVirtualLines(`git://show/${showRange[1]}`, text, showRange[2]),
                },
              ],
            };
          }
          return runGitReadOnly(cwd, ["show", tail]);
        }
      default:
        return {
          content: [
            {
              type: "text",
              text: isEn
                ? `Unsupported git:// endpoint "${head}". Supported: status, branches, diff, log, show/<ref>:<path>.`
                : `不支持的 git:// 端点 "${head}"。支持：status, branches, diff, log, show/<ref>:<path>。`,
            },
          ],
          isError: true,
        };
    }
  }

  if (scheme === "team") {
    const rawTrimmed = rest.trim().replace(/^\/+/, "");
    let rawTarget = rawTrimmed;
    let rangeSuffix: string | undefined;
    const trailingRange = /^(.+?):([0-9,-]+)$/.exec(rawTarget);
    if (trailingRange && /\d/.test(trailingRange[2]!)) {
      rawTarget = trailingRange[1]!.trim();
      rangeSuffix = trailingRange[2]!;
    }
    const qIdx = rawTarget.indexOf("?");
    let rawPath = (qIdx >= 0 ? rawTarget.slice(0, qIdx) : rawTarget).replace(
      /\/+$/g,
      "",
    );
    const queryStr = qIdx >= 0 ? rawTarget.slice(qIdx + 1) : "";
    if (!rangeSuffix) {
      const pathRange = /^(.+?):([0-9,-]+)$/.exec(rawPath);
      if (pathRange && /\d/.test(pathRange[2]!)) {
        rawPath = pathRange[1]!.replace(/\/+$/g, "");
        rangeSuffix = pathRange[2]!;
      }
    }
    const slashIdx = rawPath.indexOf("/");
    const endpoint = (
      slashIdx >= 0 ? rawPath.slice(0, slashIdx) : rawPath
    )
      .trim()
      .toLowerCase();
    const subPath =
      slashIdx >= 0 ? decodeURIComponent(rawPath.slice(slashIdx + 1).trim()) : "";
    const params = queryStr ? new URLSearchParams(queryStr) : undefined;

    const isKnownEndpoint =
      endpoint === "plan" ||
      endpoint === "timeline" ||
      endpoint === "roles" ||
      endpoint === "sizing" ||
      endpoint === "guard" ||
      endpoint === "rigor";
    const hasInvalidSubpath =
      (endpoint === "plan" ||
        endpoint === "timeline" ||
        endpoint === "guard" ||
        endpoint === "rigor") &&
      subPath.length > 0;
    if (!isKnownEndpoint || hasInvalidSubpath) {
      return {
        content: [
          {
            type: "text",
            text: isEn
              ? `Unsupported team:// endpoint "${rawTrimmed}". Supported: team://plan, team://roles (or team://roles/<name>), team://sizing (optional ?issue=<n>), team://guard, team://rigor, team://timeline.`
              : `不支持的 team:// 端点 "${rawTrimmed}"。支持：team://plan、team://roles（或 team://roles/<角色名>）、team://sizing（可选 ?issue=<编号>）、team://guard、team://rigor、team://timeline。`,
          },
        ],
        isError: true,
      };
    }

    const teamMode =
      kernel?.services.tryGet<TeamModeService>("teamMode") ??
      kernel?.services.tryGet<TeamModeService>("team.mode");
    if (!teamMode) {
      return {
        content: [
          {
            type: "text",
            text: isEn
              ? "TeamModeService is not active."
              : "团队模式服务（TeamModeService）未启用。",
          },
        ],
        isError: true,
      };
    }

    const callerSessionId =
      typeof ctx?.metadata?.sessionId === "string"
        ? ctx.metadata.sessionId.trim()
        : "";
    if (
      !callerSessionId &&
      (endpoint === "plan" ||
        endpoint === "timeline" ||
        endpoint === "rigor" ||
        !ctx?.cwd?.trim())
    ) {
      return {
        content: [
          {
            type: "text",
            text: isEn
              ? `Session context is required to read team://${endpoint}.`
              : `读取 team://${endpoint} 需要有效的会话上下文。`,
          },
        ],
        isError: true,
      };
    }
    const effectiveSessionId = callerSessionId || "default";

    if (endpoint === "timeline") {
      const res = await teamMode.timeline(effectiveSessionId);
      const formatted = JSON.stringify(res, null, 2);
      return {
        content: [
          {
            type: "text",
            text: rangeSuffix
              ? sliceVirtualLines("team://timeline", formatted, rangeSuffix)
              : formatted,
          },
        ],
      };
    }

    if (endpoint === "roles") {
      const roleName = (subPath || params?.get("name") || "").trim();
      const view = await teamMode.getRolesView(effectiveSessionId, {
        ...(ctx?.cwd ? { cwd: ctx.cwd } : {}),
        ...(roleName ? { name: roleName } : {}),
      });
      if (!view) {
        return {
          content: [
            {
              type: "text",
              text: isEn
                ? `Role "${roleName}" was not found. Read "team://roles" to list available roles.`
                : `未找到角色「${roleName}」。请先通过 read("team://roles") 查看可用角色列表。`,
            },
          ],
          isError: true,
        };
      }
      const label = roleName ? `team://roles/${roleName}` : "team://roles";
      const formatted = JSON.stringify(view, null, 2);
      return {
        content: [
          {
            type: "text",
            text: rangeSuffix
              ? sliceVirtualLines(label, formatted, rangeSuffix)
              : formatted,
          },
        ],
      };
    }

    if (endpoint === "sizing") {
      const rawIssue = (subPath || params?.get("issue") || "")
        .trim()
        .replace(/^#/, "");
      let explicitIssue: number | undefined;
      if (rawIssue) {
        const parsed = Number(rawIssue);
        if (!/^\d+$/.test(rawIssue) || !Number.isInteger(parsed) || parsed <= 0) {
          return {
            content: [
              {
                type: "text",
                text: isEn
                  ? `Invalid issue number "${rawIssue}" for team://sizing. Expected a positive integer (e.g. team://sizing?issue=571).`
                  : `team://sizing 的 Issue 编号「${rawIssue}」无效，需为正整数（例如 team://sizing?issue=571）。`,
              },
            ],
            isError: true,
          };
        }
        explicitIssue = parsed;
      }
      const promptHint = params?.get("prompt")?.trim() || undefined;
      const res = await teamMode.suggestSizing({
        ...(callerSessionId ? { sessionId: callerSessionId } : {}),
        ...(ctx?.cwd ? { cwd: ctx.cwd } : {}),
        ...(explicitIssue !== undefined ? { issue: explicitIssue } : {}),
        ...(promptHint ? { prompt: promptHint } : {}),
      });
      const label =
        explicitIssue !== undefined
          ? `team://sizing?issue=${explicitIssue}`
          : "team://sizing";
      const formatted = JSON.stringify(res, null, 2);
      return {
        content: [
          {
            type: "text",
            text: rangeSuffix
              ? sliceVirtualLines(label, formatted, rangeSuffix)
              : formatted,
          },
        ],
      };
    }

    if (endpoint === "rigor") {
      const res = await teamMode.readSessionRigor(callerSessionId);
      const formatted = JSON.stringify(res, null, 2);
      return {
        content: [
          {
            type: "text",
            text: rangeSuffix
              ? sliceVirtualLines("team://rigor", formatted, rangeSuffix)
              : formatted,
          },
        ],
      };
    }

    if (endpoint === "guard") {
      const res = await teamMode.getGuardView(effectiveSessionId, {
        ...(ctx?.cwd ? { cwd: ctx.cwd } : {}),
      });
      const formatted = JSON.stringify(res, null, 2);
      return {
        content: [
          {
            type: "text",
            text: rangeSuffix
              ? sliceVirtualLines("team://guard", formatted, rangeSuffix)
              : formatted,
          },
        ],
      };
    }

    const view = await teamMode.getPlan(effectiveSessionId);
    const formatted = JSON.stringify(view, null, 2);
    return {
      content: [
        {
          type: "text",
          text: rangeSuffix
            ? sliceVirtualLines("team://plan", formatted, rangeSuffix)
            : formatted,
        },
      ],
    };
  }

  if (scheme === "contract") {
    const target = rest.trim().replace(/^\/+|\/+$/g, "");
    const rangeMatch = /^(.+?):([0-9,-]+)$/.exec(target);
    const hasValidRange = Boolean(rangeMatch && /\d/.test(rangeMatch[2]!));
    const baseTarget = (hasValidRange ? rangeMatch![1]! : target).trim();
    const rangeSuffix = hasValidRange ? rangeMatch![2]! : undefined;

    const specMatch = /^([a-z0-9][a-z0-9._-]{0,63})(?:@(\d+))?$/i.exec(
      baseTarget,
    );
    const version =
      specMatch?.[2] !== undefined
        ? Number.parseInt(specMatch[2], 10)
        : undefined;
    if (!specMatch || (version !== undefined && version < 1)) {
      return {
        content: [
          {
            type: "text",
            text: isEn
              ? `Invalid contract:// address "${raw}". Usage: contract://<id> or contract://<id>@<version>.`
              : `无效的 contract:// 地址 "${raw}"。用法：contract://<id> 或 contract://<id>@<version>。`,
          },
        ],
        isError: true,
      };
    }
    const contractId = specMatch[1]!;

    const teamMode =
      kernel?.services.tryGet<TeamModeService>("teamMode") ??
      kernel?.services.tryGet<TeamModeService>("team.mode");
    if (!teamMode) {
      return {
        content: [
          {
            type: "text",
            text: isEn
              ? "TeamModeService is not active."
              : "团队模式服务（TeamModeService）未启用。",
          },
        ],
        isError: true,
      };
    }
    const callerSessionId =
      typeof ctx?.metadata?.sessionId === "string"
        ? ctx.metadata.sessionId.trim()
        : "";
    if (!callerSessionId) {
      return {
        content: [
          {
            type: "text",
            text: isEn
              ? "Session context is required to read contract://."
              : "读取 contract:// 需要有效的会话上下文。",
          },
        ],
        isError: true,
      };
    }

    const lookup = await teamMode.getContract(
      callerSessionId,
      contractId,
      version,
    );
    if (!lookup.found || !lookup.contract) {
      if (lookup.availableVersions.length > 0 && version !== undefined) {
        const versionsList = lookup.availableVersions
          .map((v) => `v${v}`)
          .join(", ");
        return {
          content: [
            {
              type: "text",
              text: isEn
                ? `Contract "${lookup.id}" version v${version} not found. Available versions: ${versionsList} (latest: v${lookup.latestVersion}).`
                : `未找到契约 "${lookup.id}" 的版本 v${version}。可用版本：${versionsList}（最新：v${lookup.latestVersion}）。`,
            },
          ],
          isError: true,
        };
      }
      return {
        content: [
          {
            type: "text",
            text: isEn
              ? `Contract "${contractId}" not found in team://plan for this session.`
              : `当前会话的 team://plan 中未找到契约 "${contractId}"。`,
          },
        ],
        isError: true,
      };
    }

    const snap = lookup.contract;
    const ownersText =
      snap.owners.length > 0 ? snap.owners.join(", ") : "(unassigned)";
    const label = `contract://${lookup.id}@${snap.version}`;
    const formatted = [
      `# Contract: ${snap.title} (${label})`,
      `- Owners: ${ownersText}`,
      `- Latest Version: v${lookup.latestVersion ?? snap.version}`,
      "",
      snap.body,
    ].join("\n");

    return {
      content: [
        {
          type: "text",
          text: rangeSuffix
            ? sliceVirtualLines(label, formatted, rangeSuffix)
            : formatted,
        },
      ],
    };
  }

  if (scheme === "proc") {
    const bashMgr = kernel?.services.tryGet<BashJobManager>("bashJobs");
    const agentSvc = kernel?.services.tryGet<AgentService>("agents");
    const target = rest.trim();
    const sessionId =
      typeof ctx?.metadata?.sessionId === "string"
        ? ctx.metadata.sessionId
        : undefined;
    const callerAgent = sessionId ? agentSvc?.getByChildSessionId(sessionId) : undefined;
    const scopeSessionId = callerAgent?.parentSessionId ?? sessionId;

    const rangeMatch = /^(.+?):([0-9,\-]+)$/.exec(target);
    const baseTarget = rangeMatch ? rangeMatch[1]!.trim() : target;
    const rangeSuffix = rangeMatch ? rangeMatch[2]! : undefined;

    if (baseTarget === "spill" || baseTarget === "spills") {
      const spills = defaultOutputSpillStore.listSpills(sessionId);
      if (spills.length === 0) {
        return {
          content: [
            {
              type: "text",
              text: isEn ? "No spilled command outputs." : "没有溢出的命令输出。",
            },
          ],
        };
      }
      const rows = spills.map(
        (s) =>
          `proc://spill/${s.id} (${s.lineCount} lines, ${s.byteLength} bytes) — ${s.label}`,
      );
      return { content: [{ type: "text", text: rows.join("\n") }] };
    }

    if (baseTarget.startsWith("spill/")) {
      const spillId = baseTarget.slice("spill/".length).trim();
      const loaded = defaultOutputSpillStore.readSpill(spillId);
      if (!loaded) {
        return {
          content: [
            {
              type: "text",
              text: isEn
                ? `Spilled output "${spillId}" not found.`
                : `未找到溢出输出 "${spillId}"。`,
            },
          ],
          isError: true,
        };
      }
      return {
        content: [
          {
            type: "text",
            text: sliceVirtualLines(
              `proc://spill/${spillId}`,
              loaded.text,
              rangeSuffix,
            ),
          },
        ],
      };
    }

    if (!baseTarget || baseTarget === "list") {
      const lines: string[] = [];
      const agentList = agentSvc
        ? agentSvc.listAgents(scopeSessionId ? { sessionId: scopeSessionId } : undefined)
        : [];
      for (const a of agentList) {
        lines.push(
          `agent ${a.id} (${a.name}) [${a.status}] role=${a.role}${a.lastActivity ? ` — ${a.lastActivity}` : ""}`,
        );
      }
      const allowedSessions =
        sessionId && sessionId !== "default" && agentSvc
          ? collectSessionTree(agentSvc, sessionId).sessionIds
          : sessionId
            ? new Set([sessionId])
            : undefined;
      const jobs = bashMgr
        ? bashMgr
            .listJobs()
            .filter(
              (j) =>
                !allowedSessions ||
                j.sessionId === undefined ||
                allowedSessions.has(j.sessionId),
            )
        : [];
      for (const j of jobs) {
        lines.push(
          `job ${j.id} [${j.kind}/${j.status}]${j.name ? ` (${j.name})` : ""} — ${j.command}`,
        );
      }
      if (lines.length === 0) {
        return {
          content: [
            {
              type: "text",
              text: isEn
                ? "No active agents or background jobs."
                : "没有活动的智能体或后台任务。",
            },
          ],
        };
      }
      return { content: [{ type: "text", text: lines.join("\n") }] };
    }

    if (agentSvc) {
      const agentLookup = findAgentInSessionTree(
        agentSvc,
        baseTarget,
        sessionId,
        scopeSessionId,
      );
      if (agentLookup.agent) {
        const foundAgent = agentLookup.agent;
        return {
          content: [
            {
              type: "text",
              text: `[proc://${foundAgent.id}] kind=agent name=${foundAgent.name} status=${foundAgent.status} role=${foundAgent.role} requests=${foundAgent.requestCount} continuations=${foundAgent.continuationCount}\nActivity: ${foundAgent.lastActivity ?? "-"}`,
            },
          ],
        };
      }
      if (agentLookup.denied) {
        return {
          content: [
            {
              type: "text",
              text: isEn
                ? `Access denied: process "${baseTarget}" belongs to a different session tree.`
                : `拒绝访问：进程 "${baseTarget}" 属于不同的会话树。`,
            },
          ],
          isError: true,
        };
      }
    }

    const jobLookup = bashMgr
      ? findJobInSessionTree(bashMgr, baseTarget, sessionId, agentSvc)
      : { job: undefined, denied: false };
    if (jobLookup.denied) {
      return {
        content: [
          {
            type: "text",
            text: isEn
              ? `Access denied: background job "${baseTarget}" belongs to a different session tree.`
              : `拒绝访问：后台任务 "${baseTarget}" 属于不同的会话树。`,
          },
        ],
        isError: true,
      };
    }
    const job = jobLookup.job;
    if (!job) {
      return {
        content: [
          {
            type: "text",
            text: isEn
              ? `Process "${baseTarget}" not found.`
              : `未找到进程 "${baseTarget}"。`,
          },
        ],
        isError: true,
      };
    }
    if (rangeSuffix) {
      return {
        content: [
          {
            type: "text",
            text: sliceVirtualLines(
              `proc://${job.id}`,
              job.outputTail || "",
              rangeSuffix,
            ),
          },
        ],
      };
    }
    return {
      content: [
        {
          type: "text",
          text: `[proc://${job.id}] status=${job.status} kind=${job.kind} exit=${job.exitCode ?? "-"}\nCommand: ${job.command}\n\n${job.outputTail || "(no output)"}`,
        },
      ],
    };
  }

  if (scheme === "history") {
    const agentSvc = kernel?.services.tryGet<AgentService>("agents");
    if (!agentSvc) {
      return {
        content: [
          {
            type: "text",
            text: isEn
              ? "AgentService is not active."
              : "智能体服务（AgentService）未启用。",
          },
        ],
        isError: true,
      };
    }
    const target = rest.trim();
    if (!target) {
      return {
        content: [
          {
            type: "text",
            text: isEn
              ? "Usage: history://<agent-id-or-name>"
              : "用法：history://<agent-id-or-name>",
          },
        ],
        isError: true,
      };
    }
    const sessionId =
      typeof ctx?.metadata?.sessionId === "string"
        ? ctx.metadata.sessionId
        : undefined;
    const callerAgent = sessionId ? agentSvc.getByChildSessionId(sessionId) : undefined;
    const scopeSessionId = callerAgent?.parentSessionId ?? sessionId;
    const lookup = findAgentInSessionTree(
      agentSvc,
      target,
      sessionId,
      scopeSessionId,
    );
    if (lookup.denied) {
      return {
        content: [
          {
            type: "text",
            text: isEn
              ? `Access denied: agent "${target}" belongs to a different session tree.`
              : `拒绝访问：智能体 "${target}" 属于不同的会话树。`,
          },
        ],
        isError: true,
      };
    }
    if (!lookup.agent) {
      return {
        content: [
          {
            type: "text",
            text: isEn ? `Agent "${target}" not found.` : `未找到智能体 "${target}"。`,
          },
        ],
        isError: true,
      };
    }
    try {
      const history = await agentSvc.getHistory(lookup.agent.id);
      return {
        content: [{ type: "text", text: history.formatted }],
      };
    } catch (err) {
      return {
        content: [
          { type: "text", text: err instanceof Error ? err.message : String(err) },
        ],
        isError: true,
      };
    }
  }

  if (scheme === "agent") {
    const agentSvc = kernel?.services.tryGet<AgentService>("agents");
    const sessionId =
      typeof ctx?.metadata?.sessionId === "string"
        ? ctx.metadata.sessionId
        : undefined;
    const targetRaw = rest.trim();

    if (agentSvc) {
      const callerAgent = sessionId ? agentSvc.getByChildSessionId(sessionId) : undefined;
      const scopeSessionId = callerAgent?.parentSessionId ?? sessionId;

      const rangeMatch = /^(.+?):([0-9,\-]+)$/.exec(targetRaw);
      const hasValidRange = Boolean(rangeMatch && /\d/.test(rangeMatch[2]!));
      const baseTarget = hasValidRange ? rangeMatch![1]!.trim() : targetRaw;
      const rangeSuffix = hasValidRange ? rangeMatch![2]! : undefined;

      if (!baseTarget || baseTarget === "list") {
        const agents = agentSvc.listAgents(
          scopeSessionId && scopeSessionId !== "default"
            ? { sessionId: scopeSessionId }
            : undefined,
        );
        if (agents.length === 0) {
          return {
            content: [
              {
                type: "text",
                text: isEn ? "No agents in this session." : "此会话中没有智能体。",
              },
            ],
          };
        }
        const lines = agents.map((a) => {
          const completed = isAgentCompleted(a);
          const iso = isAgentIsolationInfo(a.isolation) ? a.isolation : undefined;
          const isoPart = iso ? ` isolation=${iso.status}` : "";
          const added = iso?.linesAdded ?? a.linesAdded;
          const removed = iso?.linesRemoved ?? a.linesRemoved;
          const fileCount = iso?.changedFiles?.length;
          const changesPart =
            added > 0 || removed > 0 || (fileCount !== undefined && fileCount > 0)
              ? ` changes=+${added}/-${removed}${fileCount !== undefined ? ` (${fileCount} files)` : ""}`
              : "";
          return `${a.id} (${a.name}) [${a.status}] role=${a.role} completed=${completed}${isoPart}${changesPart}${a.model ? ` model=${a.model}` : ""} continuations=${a.continuationCount}${a.lastActivity ? ` — ${a.lastActivity}` : ""}`;
        });
        return { content: [{ type: "text", text: lines.join("\n") }] };
      }

      const slashIdx = baseTarget.indexOf("/");
      const agentKey = slashIdx >= 0 ? baseTarget.slice(0, slashIdx) : baseTarget;
      const fieldPath = slashIdx >= 0 ? baseTarget.slice(slashIdx + 1).trim() : "";

      const lookup = findAgentInSessionTree(
        agentSvc,
        agentKey,
        sessionId,
        scopeSessionId,
      );
      if (lookup.denied) {
        return {
          content: [
            {
              type: "text",
              text: isEn
                ? `Access denied: agent "${agentKey}" belongs to a different session tree.`
                : `拒绝访问：智能体 "${agentKey}" 属于不同的会话树。`,
            },
          ],
          isError: true,
        };
      }
      const agent = lookup.agent;
      if (!agent) {
        return {
          content: [
            {
              type: "text",
              text: isEn ? `Agent "${agentKey}" not found.` : `未找到智能体 "${agentKey}"。`,
            },
          ],
          isError: true,
        };
      }

      if (fieldPath === "assignment") {
        const briefText = formatAgentBrief(agent);
        return {
          content: [
            {
              type: "text",
              text: rangeSuffix
                ? sliceVirtualLines(`agent://${agent.name}/assignment`, briefText, rangeSuffix)
                : briefText,
            },
          ],
        };
      }

      if (fieldPath === "diff" || fieldPath.startsWith("diff/")) {
        if (callerAgent && callerAgent.id !== agent.id) {
          await agentSvc.recordReviewedTarget(callerAgent.id, agent.id);
        }
        const fileFilter = fieldPath.startsWith("diff/")
          ? fieldPath.slice("diff/".length).trim().replace(/^\/+/, "")
          : "";
        const snap = await loadAgentDiffSnapshot(agent);
        if (!snap) {
          return {
            content: [
              {
                type: "text",
                text: isEn
                  ? `Agent "${agent.name}" (${agent.id}) did not run in an isolated worktree; use git://diff for workspace changes or agent://${agent.name}/yield for its delivery.`
                  : `智能体 "${agent.name}" (${agent.id}) 未启用独立工作副本；请使用 git://diff 查看工作区改动，或读取 agent://${agent.name}/yield 查看交付结果。`,
              },
            ],
          };
        }
        const blocks = splitAndSanitizeUnifiedDiff(
          snap.patch,
          snap.isolation.repoRoot,
          isEn,
        );
        const offLimits = extractOffLimitsPatterns(agent);

        if (fileFilter) {
          const normFilter = fileFilter.replace(/\\/g, "/");
          const matched = blocks.filter(
            (b) =>
              b.filePath === normFilter ||
              b.filePath.endsWith(`/${normFilter}`) ||
              b.filePath.startsWith(`${normFilter}/`),
          );
          if (matched.length === 0) {
            const available =
              snap.changedFiles.length > 0
                ? snap.changedFiles.join(", ")
                : isEn
                  ? "(none)"
                  : "（无）";
            return {
              content: [
                {
                  type: "text",
                  text: isEn
                    ? `No diff found for "${fileFilter}" in agent "${agent.name}". Changed files: ${available}`
                    : `在智能体 "${agent.name}" 的改动中未找到 "${fileFilter}"。实际改动文件：${available}`,
                },
              ],
              isError: true,
            };
          }
          const filteredText = matched.map((b) => b.text).join("\n");
          const label = `agent://${agent.name}/diff/${fileFilter}`;
          return {
            content: [
              {
                type: "text",
                text:
                  opts?.full && !rangeSuffix
                    ? filteredText
                    : sliceVirtualLines(label, filteredText, rangeSuffix),
              },
            ],
          };
        }

        if (blocks.length === 0) {
          return {
            content: [
              {
                type: "text",
                text: isEn
                  ? `[agent://${agent.name}/diff] isolation=${snap.isolation.status} (no file changes)`
                  : `[agent://${agent.name}/diff] isolation=${snap.isolation.status}（无文件改动）`,
              },
            ],
          };
        }

        const totalLines = blocks.reduce((acc, b) => acc + b.lineCount, 0);
        if (totalLines > AGENT_DIFF_MAX_TOTAL_LINES && !rangeSuffix) {
          const fileRows = blocks.map((b) => {
            const flags: string[] = [];
            if (b.secret) {
              flags.push(isEn ? "content hidden" : "内容已隐藏");
            }
            if (matchesOffLimitsPattern(b.filePath, offLimits)) {
              flags.push(isEn ? "OUT_OF_SCOPE" : "越界警告");
            }
            const suffix = flags.length > 0 ? ` [${flags.join(", ")}]` : "";
            return `- ${b.filePath} (${b.lineCount} lines)${suffix}`;
          });
          const summaryMsg = isEn
            ? `[agent://${agent.name}/diff] Patch exceeds ${AGENT_DIFF_MAX_TOTAL_LINES} lines (${totalLines} lines across ${blocks.length} files, +${snap.linesAdded}/-${snap.linesRemoved}). Read per file via "agent://${agent.name}/diff/<path>":\n${fileRows.join("\n")}`
            : `[agent://${agent.name}/diff] 改动补丁超过 ${AGENT_DIFF_MAX_TOTAL_LINES} 行上限（共 ${totalLines} 行、${blocks.length} 个文件，+${snap.linesAdded}/-${snap.linesRemoved}）。请按文件读取 "agent://${agent.name}/diff/<文件路径>"：\n${fileRows.join("\n")}`;
          return {
            content: [{ type: "text", text: summaryMsg }],
          };
        }

        const fullSanitized = blocks.map((b) => b.text).join("\n");
        const label = `agent://${agent.name}/diff`;
        return {
          content: [
            {
              type: "text",
              text:
                opts?.full && !rangeSuffix
                  ? fullSanitized
                  : sliceVirtualLines(label, fullSanitized, rangeSuffix),
            },
          ],
        };
      }

      if (fieldPath === "files") {
        if (callerAgent && callerAgent.id !== agent.id) {
          await agentSvc.recordReviewedTarget(callerAgent.id, agent.id);
        }
        if (!isAgentIsolationInfo(agent.isolation)) {
          return {
            content: [
              {
                type: "text",
                text: isEn
                  ? `Agent "${agent.name}" (${agent.id}) did not run in an isolated worktree (no isolated file list); use git://status or git://diff for workspace changes, or agent://${agent.name}/yield for its delivery.`
                  : `智能体 "${agent.name}" (${agent.id}) 未启用独立工作副本（无隔离改动文件清单）；请使用 git://status 或 git://diff 查看工作区改动，或读取 agent://${agent.name}/yield 查看交付结果。`,
              },
            ],
          };
        }
        const snap = (await loadAgentDiffSnapshot(agent))!;
        const offLimits = extractOffLimitsPatterns(agent);
        const divergedPart = snap.headDiverged
          ? ` headDiverged=true${snap.headDivergedReason ? ` (${snap.headDivergedReason})` : ""}`
          : " headDiverged=false";
        const header = `[agent://${agent.name}/files] isolation=${snap.isolation.status} changes=+${snap.linesAdded}/-${snap.linesRemoved} (${snap.changedFiles.length} files)${divergedPart}`;
        if (snap.changedFiles.length === 0) {
          return {
            content: [
              {
                type: "text",
                text: `${header}\n${isEn ? "(no changed files)" : "（无改动文件）"}`,
              },
            ],
          };
        }
        const rows = snap.changedFiles.map((f) => {
          const tags: string[] = [];
          if (isSecretFilePath(f, snap.isolation.repoRoot)) {
            tags.push(isEn ? "content hidden" : "内容已隐藏");
          }
          if (matchesOffLimitsPattern(f, offLimits)) {
            tags.push(
              isEn ? "OUT_OF_SCOPE: off-limits path" : "越界警告：命中禁碰路径",
            );
          }
          return tags.length > 0 ? `- ${f} [${tags.join("; ")}]` : `- ${f}`;
        });
        const fullText = `${header}\n${rows.join("\n")}`;
        return {
          content: [
            {
              type: "text",
              text: rangeSuffix
                ? sliceVirtualLines(`agent://${agent.name}/files`, fullText, rangeSuffix)
                : fullText,
            },
          ],
        };
      }

      if (fieldPath) {
        const isExplicitYieldEndpoint =
          fieldPath === "yield" || fieldPath.startsWith("yield/");
        const effectiveFieldPath = isExplicitYieldEndpoint
          ? fieldPath === "yield"
            ? ""
            : fieldPath.slice("yield/".length).trim()
          : fieldPath;

        if (agent.yieldData === undefined) {
          return {
            content: [
              {
                type: "text",
                text: isEn
                  ? `Agent "${agent.name}" (${agent.id}) has no yield data yet (status=${agent.status}).`
                  : `智能体 "${agent.name}" (${agent.id}) 尚无产出数据（status=${agent.status}）。`,
              },
            ],
            isError: true,
          };
        }

        let cur: unknown = agent.yieldData;
        if (effectiveFieldPath) {
          const segments = effectiveFieldPath.split(/[/.]/).filter(Boolean);
          for (const seg of segments) {
            if (cur === null || cur === undefined) {
              cur = undefined;
              break;
            }
            if (Array.isArray(cur)) {
              const idx = Number(seg);
              cur = Number.isInteger(idx) ? cur[idx] : undefined;
            } else if (typeof cur === "object") {
              cur = (cur as Record<string, unknown>)[seg];
            } else {
              cur = undefined;
              break;
            }
          }
        }

        if (cur === undefined) {
          return {
            content: [
              {
                type: "text",
                text: isEn
                  ? `Field path "${effectiveFieldPath || fieldPath}" not found in yield data for agent "${agent.name}".`
                  : `在智能体 "${agent.name}" 的产出数据中未找到字段路径 "${effectiveFieldPath || fieldPath}"。`,
              },
            ],
            isError: true,
          };
        }
        const rendered = typeof cur === "string" ? cur : JSON.stringify(cur, null, 2);
        const label = `agent://${agent.name}/${fieldPath}`;
        const shouldSlice =
          Boolean(rangeSuffix) ||
          (isExplicitYieldEndpoint && !opts?.full && rendered.split(/\r?\n/).length > 500);
        return {
          content: [
            {
              type: "text",
              text: shouldSlice
                ? sliceVirtualLines(label, rendered, rangeSuffix)
                : rendered,
            },
          ],
        };
      }

      const body =
        agent.error !== undefined
          ? `Error: ${agent.error}`
          : agent.yieldData !== undefined
            ? typeof agent.yieldData === "string"
              ? agent.yieldData
              : JSON.stringify(agent.yieldData, null, 2)
            : (agent.lastActivity ?? "(running)");
      // An instance that ended without a result still carries its original
      // brief, so a successor told to "read agent://<id>" can pick the task up.
      const briefSection =
        agent.yieldData === undefined && agent.status !== "running" && agent.status !== "queued"
          ? `\n\n${formatAgentBrief(agent)}`
          : "";
      const metaLines: string[] = [];
      const verdict = agent.verdict;
      if (verdict) {
        metaLines.push(
          `Verdict: outcome=${verdict.outcome} kind=${verdict.kind} commit=${verdict.commit ?? "none"} treeHash=${verdict.treeHash ?? "none"}`,
        );
      }
      if (agent.modelSwitch) {
        const ms = agent.modelSwitch;
        const fromText = ms.from
          ? ms.fromResolved
            ? `${ms.from} -> ${ms.fromResolved}`
            : ms.from
          : "(default)";
        const toText = ms.toResolved ? `${ms.to} -> ${ms.toResolved}` : ms.to;
        const conflictsText = ms.conflicts
          .map((c) => `${c.vendor}: ${c.authors.join("、")}`)
          .join("；");
        metaLines.push(
          isEn
            ? `Model switched (${ms.reason}): ${fromText} -> ${toText}${ms.toVendor ? ` [${ms.toVendor}]` : ""}${conflictsText ? ` (conflicts: ${conflictsText})` : ""}`
            : `模型已自动更换（跨厂商规则）：${fromText} → ${toText}${ms.toVendor ? ` [${ms.toVendor}]` : ""}${conflictsText ? `（冲突作者与厂商：${conflictsText}）` : ""}`,
        );
      }
      if (agent.termination) {
        const t = agent.termination;
        const actor =
          t.by === "user"
            ? isEn
              ? "user"
              : "用户"
            : t.by === "lead"
              ? isEn
                ? "lead"
                : "主控"
              : isEn
                ? "system"
                : "系统";
        const reasonPart = t.reason?.trim()
          ? isEn
            ? `reason: ${t.reason.trim()}`
            : `原因：${t.reason.trim()}`
          : isEn
            ? "no reason provided"
            : "未填写原因";
        metaLines.push(
          isEn
            ? `Terminated by ${actor} (${reasonPart})`
            : `终止记录：由${actor}终止（${reasonPart}）`,
        );
      }
      const metaSection = metaLines.length > 0 ? `\n${metaLines.join("\n")}` : "";
      const fullOverview = `[agent://${agent.id}] name=${agent.name} status=${agent.status} role=${agent.role} completed=${isAgentCompleted(agent)}${agent.model ? ` model=${agent.model}` : ""} requests=${agent.requestCount} continuations=${agent.continuationCount}${metaSection}\n\n${body}${briefSection}`;

      return {
        content: [
          {
            type: "text",
            text: rangeSuffix
              ? sliceVirtualLines(`agent://${agent.name}`, fullOverview, rangeSuffix)
              : fullOverview,
          },
        ],
      };
    }

    return {
      content: [
        {
          type: "text",
          text: isEn ? "No agent service active." : "智能体服务未启用。",
        },
      ],
    };
  }

  if (scheme === "session" || scheme === "mira") {
    return readSessionInternalUrl(scheme, rest, ctx, kernel, opts);
  }

  return {
    content: [
      {
        type: "text",
        text: isEn
          ? `Unsupported internal URL scheme "${scheme}://". Built-in: local://, git://, proc://, agent://, history://, session:// (or install a plugin contributing internal.url.handler).`
          : `不支持的内部 URL 协议 "${scheme}://"。内置支持：local://、git://、proc://、agent://、history://、session://（或安装提供 internal.url.handler 的插件）。`,
      },
    ],
    isError: true,
  };
}

interface StructuredSessionTurn {
  readonly turnIndex: number;
  readonly user: string;
  readonly tools: readonly string[];
  readonly extraToolCount: number;
  readonly assistant: string;
  readonly error?: string;
}

const MAX_SESSION_TRANSCRIPT_CHARS = 24_000;
const MAX_SINGLE_TURN_CHARS = 32_000;
const MAX_TURN_TOOLS_SHOWN = 8;

function safeDecodeUriComponent(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function normalizeWorkspacePath(raw?: string): string {
  if (!raw?.trim()) return "";
  return path.resolve(raw.trim()).replace(/\\/g, "/").replace(/\/+$/, "");
}

function isSameProjectSession(
  session: Pick<SessionSummary, "cwd" | "projectCwd">,
  callerCwd?: string,
): boolean {
  const normCaller = normalizeWorkspacePath(callerCwd);
  if (!normCaller) return false;
  const sessProj = normalizeWorkspacePath(session.projectCwd ?? session.cwd);
  const sessCwd = normalizeWorkspacePath(session.cwd);
  return (
    sessProj === normCaller ||
    sessCwd === normCaller ||
    normCaller.startsWith(`${sessProj}/`) ||
    sessCwd.startsWith(`${normCaller}/`)
  );
}

function formatSessionTimestamp(ts?: number): string {
  if (!ts || !Number.isFinite(ts)) return "-";
  return new Date(ts).toISOString().slice(0, 16).replace("T", " ");
}

function cleanUserPromptReferences(raw: string): string {
  return raw
    .replace(
      /<referenced_conversation\s+id="([^"]+)"\s+title="([^"]*)"[^>]*>[\s\S]*?<\/referenced_conversation>/g,
      (_m, id: string, title: string) =>
        `[Referenced conversation: ${title || id} (mira://session/${encodeURIComponent(id)})]`,
    )
    .trim();
}

function summarizeInlineText(raw: string, maxLen = 180): string {
  const single = cleanUserPromptReferences(raw).replace(/\s+/g, " ").trim();
  if (single.length <= maxLen) return single;
  return `${single.slice(0, maxLen - 1)}…`;
}

function escapeMarkdownLinkLabel(label: string): string {
  return label.replace(/[[\]\r\n]+/g, " ").replace(/\s+/g, " ").trim();
}

function formatSessionTitleLabel(session: Pick<SessionSummary, "id" | "title">): string {
  const raw = (session.title ?? "").trim();
  return escapeMarkdownLinkLabel(raw) || `Session ${session.id.slice(0, 8)}`;
}

function extractStructuredSessionTurns(
  events: readonly StoredEvent[],
): readonly StructuredSessionTurn[] {
  const turns: StructuredSessionTurn[] = [];
  let current:
    | {
        turnIndex: number;
        user: string;
        tools: string[];
        extraToolCount: number;
        assistant: string;
        error?: string;
      }
    | undefined;

  for (const row of events) {
    if (row.type === "session.user_prompt") {
      const payload = row.payload as
        | {
            text?: unknown;
            source?: unknown;
            checkpoint?: { turnIndex?: unknown };
          }
        | undefined;
      if (payload?.source === "inbox" || payload?.source === "system") {
        continue;
      }
      if (current) {
        turns.push(current);
      }
      const explicitIdx =
        typeof payload?.checkpoint?.turnIndex === "number" &&
        Number.isInteger(payload.checkpoint.turnIndex) &&
        payload.checkpoint.turnIndex >= 0
          ? payload.checkpoint.turnIndex
          : turns.length;
      const rawText = typeof payload?.text === "string" ? payload.text : "";
      current = {
        turnIndex: explicitIdx,
        user: cleanUserPromptReferences(rawText),
        tools: [],
        extraToolCount: 0,
        assistant: "",
      };
    } else if (row.type === "session.event" && current) {
      const payload = row.payload as
        | {
            event?: {
              type?: string;
              text?: string;
              name?: string;
              input?: unknown;
              reason?: string;
              error?: string;
            };
          }
        | undefined;
      const ev = payload?.event;
      if (!ev) continue;
      if (ev.type === "text.delta" && typeof ev.text === "string") {
        current.assistant += ev.text;
      } else if (ev.type === "tool.start" && typeof ev.name === "string") {
        if (current.tools.length < MAX_TURN_TOOLS_SHOWN) {
          const argPreview =
            ev.input !== undefined
              ? JSON.stringify(ev.input).slice(0, 120)
              : "";
          current.tools.push(`${ev.name}(${argPreview})`);
        } else {
          current.extraToolCount += 1;
        }
      } else if (ev.type === "turn.end" && ev.reason === "error" && ev.error) {
        current.error = ev.error;
      }
    }
  }
  if (current) {
    turns.push(current);
  }
  return turns;
}

function formatSingleSessionTurn(
  sessionId: string,
  turn: StructuredSessionTurn,
  maxChars: number,
): string {
  const encodedId = encodeURIComponent(sessionId);
  const header = `### Turn ${turn.turnIndex} (mira://session/${encodedId}?turn=${turn.turnIndex})`;
  const parts: string[] = [header];
  if (turn.user) {
    const userBudget = Math.max(400, Math.floor(maxChars * 0.35));
    const userBody =
      turn.user.length > userBudget
        ? `${turn.user.slice(0, userBudget)}…`
        : turn.user;
    parts.push(`**User**:\n${userBody}`);
  }
  if (turn.tools.length > 0) {
    const toolLines = turn.tools.map((t) => `- [tool] ${t}`);
    if (turn.extraToolCount > 0) {
      toolLines.push(`- [tool] … (+${turn.extraToolCount} more tool calls)`);
    }
    parts.push(toolLines.join("\n"));
  }
  const trimmedAssistant = turn.assistant.trim();
  if (trimmedAssistant) {
    const usedSoFar = parts.join("\n\n").length;
    const assistantBudget = Math.max(600, maxChars - usedSoFar - 80);
    const assistantBody =
      trimmedAssistant.length > assistantBudget
        ? `${trimmedAssistant.slice(0, assistantBudget)}\n… (turn ${turn.turnIndex} output truncated; use session://${encodedId}?turn=${turn.turnIndex} to inspect)`
        : trimmedAssistant;
    parts.push(`**Assistant**:\n${assistantBody}`);
  }
  if (turn.error) {
    parts.push(`**Error**: ${turn.error}`);
  }
  return parts.join("\n\n");
}

function formatSessionListEntry(
  session: SessionSummary,
  callerCwd?: string,
): string {
  const title = formatSessionTitleLabel(session);
  const encodedId = encodeURIComponent(session.id);
  const deepLink = `mira://session/${encodedId}`;
  const projPath = session.projectCwd ?? session.cwd;
  const projName = path.basename(projPath) || projPath;
  const sameProj = isSameProjectSession(session, callerCwd);
  const tags: string[] = [];
  if (session.archived) {
    tags.push("[archived]");
  } else if (session.status === "running") {
    tags.push("[running]");
  }
  if (sameProj) {
    tags.push("[current-project]");
  }
  const tagSuffix = tags.length > 0 ? ` ${tags.join(" ")}` : "";
  const updated = formatSessionTimestamp(
    session.lastActiveAt ?? session.archivedAt ?? session.createdAt,
  );
  const lines = [
    `- [${title}](${deepLink})${tagSuffix} · project: ${projName} (${projPath}) · updated: ${updated}`,
  ];
  const snippetSource =
    session.searchSnippet ??
    session.recap?.text ??
    session.outcome?.summary ??
    "";
  if (snippetSource.trim()) {
    const label = session.searchSnippet ? "Match" : "Summary";
    lines.push(`  ${label}: ${summarizeInlineText(snippetSource, 200)}`);
  }
  lines.push(`  Read transcript: session://${encodedId}`);
  return lines.join("\n");
}

async function readSessionInternalUrl(
  scheme: string,
  rest: string,
  ctx?: ToolContext,
  kernel?: Kernel,
  opts?: { full?: boolean },
): Promise<ToolResult> {
  const isEn = isEnglishUiLanguage(
    kernel?.services.tryGet<MiraConfigStore>("mira.config.store")?.read().language,
  );
  const sessionSvc = kernel?.services.tryGet<SessionService>("sessions");
  if (!sessionSvc) {
    return {
      content: [
        {
          type: "text",
          text: isEn
            ? "SessionService is not active."
            : "会话服务（SessionService）未启用。",
        },
      ],
      isError: true,
    };
  }

  const qIdx = rest.indexOf("?");
  const rawPathPart = (qIdx >= 0 ? rest.slice(0, qIdx) : rest)
    .replace(/^\/+/, "")
    .replace(/\/+$/, "")
    .trim();
  const params = new URLSearchParams(qIdx >= 0 ? rest.slice(qIdx + 1) : "");

  // Support reading `mira://session/<id>[?turn=<n>]` directly via `read` as an ergonomic alias
  if (scheme === "mira") {
    if (!rawPathPart.toLowerCase().startsWith("session/")) {
      return {
        content: [
          {
            type: "text",
            text: isEn
              ? `Unsupported mira:// read target "mira://${rest}". To read a session transcript, use session://<sessionId> or mira://session/<sessionId>.`
              : `不支持的 mira:// 读取目标 "mira://${rest}"。要读取会话记录，请使用 session://<sessionId> 或 mira://session/<sessionId>。`,
          },
        ],
        isError: true,
      };
    }
    const targetId = safeDecodeUriComponent(
      rawPathPart.slice("session/".length).trim(),
    );
    return readSingleSessionTranscript(sessionSvc, targetId, params, false, isEn);
  }

  const callerSessionId =
    typeof ctx?.metadata?.sessionId === "string"
      ? ctx.metadata.sessionId
      : undefined;
  const agentSvc = kernel?.services.tryGet<AgentService>("agents");
  const callerRootSessionId =
    callerSessionId && agentSvc
      ? (() => {
          let cur = callerSessionId;
          const seen = new Set<string>([cur]);
          while (true) {
            const parent = agentSvc.getByChildSessionId(cur);
            if (!parent?.parentSessionId || seen.has(parent.parentSessionId)) {
              break;
            }
            cur = parent.parentSessionId;
            seen.add(cur);
          }
          return cur;
        })()
      : callerSessionId;
  const callerCwd = ctx?.cwd;

  const archivedMode = (params.get("archived") ?? "true").trim().toLowerCase();
  const includeArchived = archivedMode !== "false" && archivedMode !== "0";
  const onlyArchived = archivedMode === "only";
  const scopeMode = (
    params.get("cwd") ??
    params.get("scope") ??
    params.get("project") ??
    "all"
  )
    .trim()
    .toLowerCase();
  const strictCurrentProject =
    scopeMode === "current" ||
    scopeMode === "workspace" ||
    scopeMode === "project";
  const includeSubagents = params.get("subagents") === "true";

  const queryFromParams = (
    params.get("q") ??
    params.get("query") ??
    params.get("search") ??
    ""
  ).trim();

  // 1. Search mode: `session://search/<query>` or `session://search?q=<query>` or `session://list?q=<query>`
  if (
    rawPathPart === "search" ||
    rawPathPart.startsWith("search/") ||
    ((rawPathPart === "" || rawPathPart === "list") && queryFromParams.length > 0)
  ) {
    const inlineQuery = rawPathPart.startsWith("search/")
      ? safeDecodeUriComponent(rawPathPart.slice("search/".length)).trim()
      : "";
    const query = inlineQuery || queryFromParams;
    if (!query) {
      return {
        content: [
          {
            type: "text",
            text: isEn
              ? "Usage: session://search/<query> (optional ?archived=true|false|only&cwd=current|all&limit=20) or session://list"
              : "用法：session://search/<query>（可选 ?archived=true|false|only&cwd=current|all&limit=20）或 session://list",
          },
        ],
        isError: true,
      };
    }

    const rawLimit = Number(params.get("limit") ?? 20);
    const limit = Number.isFinite(rawLimit)
      ? Math.max(1, Math.min(80, Math.floor(rawLimit)))
      : 20;

    const candidates = await sessionSvc.searchSessions(query, {
      includeArchived,
      limit: Math.min(200, limit * 4),
    });

    const qLower = query.toLowerCase();
    const filtered = candidates.filter((s) => {
      if (s.status === "disposed") return false;
      const isDirectIdHit = s.id.toLowerCase() === qLower;
      if (
        !isDirectIdHit &&
        (s.id === callerSessionId || s.id === callerRootSessionId)
      ) {
        return false;
      }
      if (!isDirectIdHit && !includeSubagents && s.parentSessionId) {
        return false;
      }
      if (onlyArchived && !s.archived) return false;
      if (!includeArchived && s.archived) return false;
      if (strictCurrentProject && !isSameProjectSession(s, callerCwd)) {
        return false;
      }
      return true;
    });

    // Prioritize exact/prefix ID matches, then current-workspace hits, while preserving FTS rank order within each bucket
    const idBucket: SessionSummary[] = [];
    const sameProjBucket: SessionSummary[] = [];
    const otherProjBucket: SessionSummary[] = [];
    for (const s of filtered) {
      if (s.id.toLowerCase().startsWith(qLower)) {
        idBucket.push(s);
      } else if (isSameProjectSession(s, callerCwd)) {
        sameProjBucket.push(s);
      } else {
        otherProjBucket.push(s);
      }
    }
    const ranked = [...idBucket, ...sameProjBucket, ...otherProjBucket].slice(
      0,
      limit,
    );

    if (ranked.length === 0) {
      return {
        content: [
          {
            type: "text",
            text: isEn
              ? `No sessions found matching "${query}" (${onlyArchived ? "archived only" : includeArchived ? "active + archived" : "active only"}).`
              : `未找到匹配 "${query}" 的会话（${onlyArchived ? "仅已归档" : includeArchived ? "活动 + 已归档" : "仅活动"}）。`,
          },
        ],
      };
    }

    const header = `Found ${ranked.length} session(s) matching "${query}" (use \`[Title](mira://session/<id>)\` when linking in replies):`;
    const body = ranked
      .map((s) => formatSessionListEntry(s, callerCwd))
      .join("\n");
    return {
      content: [{ type: "text", text: `${header}\n${body}` }],
    };
  }

  // 2. List mode: `session://` or `session://list`
  if (rawPathPart === "" || rawPathPart === "list") {
    const rawLimit = Number(params.get("limit") ?? 30);
    const limit = Number.isFinite(rawLimit)
      ? Math.max(1, Math.min(100, Math.floor(rawLimit)))
      : 30;

    const all = sessionSvc
      .listSessions({ includeArchived })
      .filter((s) => {
        if (s.status === "disposed") return false;
        if (s.id === callerSessionId || s.id === callerRootSessionId) {
          return false;
        }
        if (!includeSubagents && s.parentSessionId) return false;
        if (onlyArchived && !s.archived) return false;
        if (strictCurrentProject && !isSameProjectSession(s, callerCwd)) {
          return false;
        }
        return true;
      });

    const sorted = [...all].sort((a, b) => {
      const aSame = isSameProjectSession(a, callerCwd) ? 1 : 0;
      const bSame = isSameProjectSession(b, callerCwd) ? 1 : 0;
      if (aSame !== bSame) return bSame - aSame;
      const aTime = a.lastActiveAt ?? a.archivedAt ?? a.createdAt;
      const bTime = b.lastActiveAt ?? b.archivedAt ?? b.createdAt;
      return bTime - aTime;
    });

    const shown = sorted.slice(0, limit);
    if (shown.length === 0) {
      return {
        content: [
          {
            type: "text",
            text: isEn
              ? "No matching other sessions found."
              : "未找到匹配的其他会话。",
          },
        ],
      };
    }

    const header = `Sessions (showing ${shown.length} of ${sorted.length}; use \`[Title](mira://session/<id>)\` when linking in replies):`;
    const body = shown
      .map((s) => formatSessionListEntry(s, callerCwd))
      .join("\n");
    return {
      content: [{ type: "text", text: `${header}\n${body}` }],
    };
  }

  // 3. Single session transcript mode: `session://<sessionId>[?turn=<n>|?turns=<a>-<b>]`
  const targetId = safeDecodeUriComponent(rawPathPart);
  return readSingleSessionTranscript(sessionSvc, targetId, params, opts?.full === true, isEn);
}

async function readSingleSessionTranscript(
  sessionSvc: SessionService,
  targetIdRaw: string,
  params: URLSearchParams,
  fullMode = false,
  isEn = false,
): Promise<ToolResult> {
  const targetId = targetIdRaw.trim();
  if (!targetId) {
    return {
      content: [
        {
          type: "text",
          text: isEn
            ? "Usage: session://<sessionId> (optional ?turn=<n> or ?turns=<start>-<end>), session://search/<query>, or session://list"
            : "用法：session://<sessionId>（可选 ?turn=<n> 或 ?turns=<start>-<end>）、session://search/<query> 或 session://list",
        },
      ],
      isError: true,
    };
  }

  let summary = sessionSvc.getSession(targetId);
  if (!summary && targetId.length >= 6) {
    const prefixLower = targetId.toLowerCase();
    const matches = sessionSvc
      .listSessions({ includeArchived: true })
      .filter(
        (s) =>
          s.status !== "disposed" && s.id.toLowerCase().startsWith(prefixLower),
      );
    if (matches.length === 1) {
      summary = matches[0];
    } else if (matches.length > 1) {
      const candidates = matches
        .slice(0, 10)
        .map(
          (s) =>
            `- [${formatSessionTitleLabel(s)}](mira://session/${encodeURIComponent(s.id)}) (${s.id})`,
        )
        .join("\n");
      return {
        content: [
          {
            type: "text",
            text: isEn
              ? `Ambiguous session ID prefix "${targetId}". Matching sessions:\n${candidates}`
              : `会话 ID 前缀 "${targetId}" 存在歧义。匹配的会话：\n${candidates}`,
          },
        ],
        isError: true,
      };
    }
  }

  if (!summary || summary.status === "disposed") {
    return {
      content: [
        {
          type: "text",
          text: isEn
            ? `Session "${targetId}" not found. Use session://search/<query> or session://list to find valid session IDs.`
            : `未找到会话 "${targetId}"。请使用 session://search/<query> 或 session://list 查找有效的会话 ID。`,
        },
      ],
      isError: true,
    };
  }

  const events = await sessionSvc.getHistory(summary.id);
  const turns = extractStructuredSessionTurns(events);
  const title = formatSessionTitleLabel(summary);
  const encodedId = encodeURIComponent(summary.id);
  const projPath = summary.projectCwd ?? summary.cwd;
  const statusLabel = summary.archived
    ? `archived (${summary.status})`
    : summary.status;

  const metaLines: string[] = [
    `# Session: ${title}`,
    `- Link: [${title}](mira://session/${encodedId})`,
    `- ID: ${summary.id} · Status: ${statusLabel} · Project: ${projPath}`,
    `- Updated: ${formatSessionTimestamp(summary.lastActiveAt ?? summary.archivedAt ?? summary.createdAt)} · Total turns: ${turns.length}`,
  ];
  if (summary.recap?.text?.trim()) {
    metaLines.push(`- Recap: ${summarizeInlineText(summary.recap.text, 260)}`);
  }
  if (summary.outcome?.summary?.trim()) {
    metaLines.push(
      `- Outcome (${summary.outcome.state}): ${summarizeInlineText(summary.outcome.summary, 260)}`,
    );
  }

  if (turns.length === 0) {
    metaLines.push("", "(No recorded conversation turns in this session.)");
    return {
      content: [{ type: "text", text: metaLines.join("\n") }],
    };
  }

  const isFull =
    fullMode ||
    params.get("full") === "true" ||
    params.get("full") === "1";
  const singleTurnCap = isFull ? 120_000 : MAX_SINGLE_TURN_CHARS;
  const transcriptCap = isFull ? 120_000 : MAX_SESSION_TRANSCRIPT_CHARS;
  const defaultTurnCap = isFull ? 60_000 : 8_000;

  // Optional `?turn=<n>` (0-based)
  const singleTurnRaw = params.get("turn");
  if (singleTurnRaw !== null && singleTurnRaw.trim() !== "") {
    const turnIdx = Number(singleTurnRaw);
    if (!Number.isInteger(turnIdx) || turnIdx < 0) {
      return {
        content: [
          {
            type: "text",
            text: isEn
              ? `Invalid turn index "${singleTurnRaw}". Expected 0-based integer in 0..${turns.length - 1}.`
              : `无效的轮次索引 "${singleTurnRaw}"。期望 0..${turns.length - 1} 范围内的从 0 开始的整数。`,
          },
        ],
        isError: true,
      };
    }
    const found =
      turns.find((t) => t.turnIndex === turnIdx) ?? turns[turnIdx];
    if (!found) {
      return {
        content: [
          {
            type: "text",
            text: isEn
              ? `Turn ${turnIdx} out of range (session has ${turns.length} turn(s), indexed 0..${turns.length - 1}).`
              : `轮次 ${turnIdx} 超出范围（会话共有 ${turns.length} 轮，索引为 0..${turns.length - 1}）。`,
          },
        ],
        isError: true,
      };
    }
    const formattedTurn = formatSingleSessionTurn(
      summary.id,
      found,
      singleTurnCap,
    );
    return {
      content: [
        { type: "text", text: `${metaLines.join("\n")}\n\n${formattedTurn}` },
      ],
    };
  }

  // Optional `?turns=<start>-<end>` (0-based inclusive)
  const rangeRaw = params.get("turns");
  if (rangeRaw !== null && rangeRaw.trim() !== "") {
    const m = /^(\d+)-(\d*)$/.exec(rangeRaw.trim());
    if (!m) {
      return {
        content: [
          {
            type: "text",
            text: isEn
              ? `Invalid turns range "${rangeRaw}". Expected format: ?turns=0-4`
              : `无效的轮次范围 "${rangeRaw}"。期望格式：?turns=0-4`,
          },
        ],
        isError: true,
      };
    }
    const startIdx = Number(m[1]);
    const endIdx = m[2] ? Number(m[2]) : turns.length - 1;
    const selected = turns.filter(
      (t, idx) =>
        (t.turnIndex >= startIdx && t.turnIndex <= endIdx) ||
        (idx >= startIdx && idx <= endIdx),
    );
    if (selected.length === 0) {
      return {
        content: [
          {
            type: "text",
            text: isEn
              ? `No turns matched range ${startIdx}-${endIdx} (valid: 0..${turns.length - 1}).`
              : `范围 ${startIdx}-${endIdx} 内没有匹配的轮次（有效范围：0..${turns.length - 1}）。`,
          },
        ],
        isError: true,
      };
    }
    const perTurnCap = Math.max(
      1800,
      Math.floor(transcriptCap / selected.length),
    );
    const body = selected
      .map((t) => formatSingleSessionTurn(summary.id, t, perTurnCap))
      .join("\n\n");
    return {
      content: [{ type: "text", text: `${metaLines.join("\n")}\n\n${body}` }],
    };
  }

  // Default view: include all turns if within budget; otherwise render an index of earlier turns + recent turns in full.
  const formattedAll = turns.map((t) =>
    formatSingleSessionTurn(summary.id, t, defaultTurnCap),
  );
  const fullJoined = formattedAll.join("\n\n");
  if (fullJoined.length <= transcriptCap) {
    return {
      content: [
        { type: "text", text: `${metaLines.join("\n")}\n\n${fullJoined}` },
      ],
    };
  }

  const keptBlocks: string[] = [];
  let firstKeptArrayIdx = turns.length;
  let usedChars = 0;
  for (let i = turns.length - 1; i >= 0; i--) {
    const block = formattedAll[i]!;
    if (
      keptBlocks.length > 0 &&
      usedChars + block.length + 2 > MAX_SESSION_TRANSCRIPT_CHARS - 3_000
    ) {
      break;
    }
    keptBlocks.unshift(block);
    usedChars += block.length + 2;
    firstKeptArrayIdx = i;
  }

  const indexLines: string[] = ["## Earlier Turns Index"];
  for (let i = 0; i < firstKeptArrayIdx; i++) {
    const t = turns[i]!;
    const preview = summarizeInlineText(t.user || t.assistant, 120) || "(empty)";
    indexLines.push(
      `- Turn ${t.turnIndex}: "${preview}" → read \`session://${encodedId}?turn=${t.turnIndex}\``,
    );
  }
  indexLines.push(
    "",
    `_Showing full content for recent turns (${turns[firstKeptArrayIdx]?.turnIndex ?? 0}..${turns[turns.length - 1]!.turnIndex}). Use \`session://${encodedId}?turn=<n>\` or \`session://${encodedId}?turns=<a>-<b>\` to inspect earlier turns in full._`,
  );

  return {
    content: [
      {
        type: "text",
        text: `${metaLines.join("\n")}\n\n${indexLines.join("\n")}\n\n${keptBlocks.join("\n\n")}`,
      },
    ],
  };
}

interface ParsedDirectFixPayload {
  readonly verdict: "changes_requested";
  readonly items: readonly AgentDirectFixItem[];
  readonly verify?: string;
}

const DIRECT_FIX_FORMAT_EXAMPLE = `{
  "verdict": "changes_requested",
  "items": [
    {
      "file": "src/example.ts",
      "line": 42,
      "problem": "Concrete defect description",
      "expected": "Expected fix behavior",
      "severity": "P0"
    }
  ],
  "verify": "bun test src/example.test.ts"
}`;

function parseDirectFixPayload(
  rawContent: string,
  isEn: boolean,
):
  | { readonly ok: true; readonly value: ParsedDirectFixPayload }
  | { readonly ok: false; readonly error: string } {
  const formatHint = isEn
    ? `Expected strict JSON matching:\n${DIRECT_FIX_FORMAT_EXAMPLE}`
    : `必须传入符合以下结构的严格 JSON（verdict="changes_requested"，items 含 1..20 条，每条包含非空 file/problem/expected 与 severity="P0"|"P1"|"P2"，可选正整数 line 与字符串 verify）：\n${DIRECT_FIX_FORMAT_EXAMPLE}`;

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawContent.trim());
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      error: isEn
        ? `Invalid JSON for agent://<author>/fix: ${detail}\n\n${formatHint}`
        : `agent://<原作者>/fix 的 JSON 解析失败：${detail}\n\n${formatHint}`,
    };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      ok: false,
      error: isEn
        ? `Invalid direct-fix payload: body must be a JSON object.\n\n${formatHint}`
        : `无效的直返请求体：必须为 JSON 对象。\n\n${formatHint}`,
    };
  }

  const obj = parsed as Record<string, unknown>;
  if (obj.verdict !== "changes_requested") {
    return {
      ok: false,
      error: isEn
        ? `Invalid direct-fix "verdict": expected "changes_requested", received ${JSON.stringify(obj.verdict)}.\n\n${formatHint}`
        : `直返字段 "verdict" 无效：必须为 "changes_requested"，实际收到 ${JSON.stringify(obj.verdict)}。\n\n${formatHint}`,
    };
  }

  if (!Array.isArray(obj.items) || obj.items.length < 1 || obj.items.length > 20) {
    return {
      ok: false,
      error: isEn
        ? `Invalid direct-fix "items": must be an array of 1..20 defect items.\n\n${formatHint}`
        : `直返字段 "items" 无效：必须为包含 1..20 条缺陷项的数组。\n\n${formatHint}`,
    };
  }

  if (obj.verify !== undefined && typeof obj.verify !== "string") {
    return {
      ok: false,
      error: isEn
        ? `Invalid direct-fix "verify": expected string when provided.\n\n${formatHint}`
        : `直返字段 "verify" 无效：提供时必须为字符串。\n\n${formatHint}`,
    };
  }

  const items: AgentDirectFixItem[] = [];
  for (let i = 0; i < obj.items.length; i++) {
    const rawItem = obj.items[i];
    if (!rawItem || typeof rawItem !== "object" || Array.isArray(rawItem)) {
      return {
        ok: false,
        error: isEn
          ? `Invalid direct-fix items[${i}]: expected an object.\n\n${formatHint}`
          : `直返 items[${i}] 无效：必须为对象。\n\n${formatHint}`,
      };
    }
    const rec = rawItem as Record<string, unknown>;
    const file = typeof rec.file === "string" ? rec.file.trim() : "";
    const problem = typeof rec.problem === "string" ? rec.problem.trim() : "";
    const expected = typeof rec.expected === "string" ? rec.expected.trim() : "";
    const severity = rec.severity;
    if (!file || !problem || !expected) {
      return {
        ok: false,
        error: isEn
          ? `Invalid direct-fix items[${i}]: "file", "problem", and "expected" must all be non-empty strings.\n\n${formatHint}`
          : `直返 items[${i}] 无效："file"、"problem"、"expected" 均须为非空字符串。\n\n${formatHint}`,
      };
    }
    if (severity !== "P0" && severity !== "P1" && severity !== "P2") {
      return {
        ok: false,
        error: isEn
          ? `Invalid direct-fix items[${i}].severity: expected "P0" | "P1" | "P2", received ${JSON.stringify(severity)}.\n\n${formatHint}`
          : `直返 items[${i}].severity 无效：必须为 "P0" | "P1" | "P2"，实际收到 ${JSON.stringify(severity)}。\n\n${formatHint}`,
      };
    }
    let line: number | undefined;
    if (rec.line !== undefined) {
      if (
        typeof rec.line !== "number" ||
        !Number.isInteger(rec.line) ||
        rec.line <= 0
      ) {
        return {
          ok: false,
          error: isEn
            ? `Invalid direct-fix items[${i}].line: expected a positive integer when provided.\n\n${formatHint}`
            : `直返 items[${i}].line 无效：提供时必须为正整数。\n\n${formatHint}`,
        };
      }
      line = rec.line;
    }
    items.push({
      file,
      ...(line !== undefined ? { line } : {}),
      problem,
      expected,
      severity: severity as AgentDirectFixSeverity,
    });
  }

  const verify =
    typeof obj.verify === "string" && obj.verify.trim().length > 0
      ? obj.verify.trim()
      : undefined;

  return {
    ok: true,
    value: {
      verdict: "changes_requested",
      items,
      ...(verify ? { verify } : {}),
    },
  };
}

function formatDirectFixItemsMarkdown(
  items: readonly AgentDirectFixItem[],
  verify: string | undefined,
  isEn: boolean,
): string {
  const lines = items.map((it, idx) => {
    const loc = it.line ? `${it.file}:${it.line}` : it.file;
    return isEn
      ? `${idx + 1}. **[${it.severity}] \`${loc}\`**\n   - Problem: ${it.problem}\n   - Expected: ${it.expected}`
      : `${idx + 1}. **[${it.severity}] \`${loc}\`**\n   - 问题：${it.problem}\n   - 期望：${it.expected}`;
  });
  if (verify) {
    lines.push(
      "",
      isEn ? `**Verify command**: \`${verify}\`` : `**验证命令**：\`${verify}\``,
    );
  }
  return lines.join("\n");
}

function formatDirectFixRepairOrder(options: {
  readonly reviewerName: string;
  readonly reviewerRole: string;
  readonly round: number;
  readonly maxRounds: number;
  readonly items: readonly AgentDirectFixItem[];
  readonly verify?: string;
  readonly isEn: boolean;
}): string {
  const itemsMd = formatDirectFixItemsMarkdown(
    options.items,
    options.verify,
    options.isEn,
  );
  if (options.isEn) {
    return [
      `## Peer Direct-Fix Request (Round ${options.round}/${options.maxRounds})`,
      `- Reviewer: \`${options.reviewerName}\` (${options.reviewerRole})`,
      "",
      itemsMd,
      "",
      `Please fix the defect(s) above directly in your current working directory, run verification, and call \`yield\` when done (\`${options.reviewerName}\` will be woken automatically to recheck your updated diff).`,
    ].join("\n");
  }
  return [
    `## 同级直返返修单（第 ${options.round}/${options.maxRounds} 轮）`,
    `- 评审人：\`${options.reviewerName}\`（${options.reviewerRole}）`,
    "",
    itemsMd,
    "",
    `请在当前工作目录直接完成上述修复并验证，完成后调用 \`yield\` 交付（系统将自动唤醒 \`${options.reviewerName}\` 复核你的最新改动）。`,
  ].join("\n");
}

function formatDirectFixEscalationMarkdown(options: {
  readonly reviewer: AgentRecord;
  readonly author: AgentRecord;
  readonly previousRounds: readonly AgentDirectFixRoundSummary[];
  readonly currentRound: number;
  readonly currentItems: readonly AgentDirectFixItem[];
  readonly currentVerify?: string;
  readonly isEn: boolean;
}): string {
  const sections: string[] = [
    options.isEn
      ? `Peer direct-fix between **${options.reviewer.name}** (${options.reviewer.role}) and **${options.author.name}** (\`agent://${options.author.id}\`) exceeded the 2-round cap (attempting round ${options.currentRound}). Escalated to lead for adjudication.`
      : `评审人 **${options.reviewer.name}**（${options.reviewer.role}）对 **${options.author.name}**（\`agent://${options.author.id}\`）的同级直返已超过 2 轮上限（当前为第 ${options.currentRound} 轮），已停止自动唤醒原作者并上交主控裁决。`,
  ];
  for (const hist of options.previousRounds) {
    sections.push(
      options.isEn
        ? `### Round ${hist.round} (previous)`
        : `### 第 ${hist.round} 轮（前序返修）`,
      formatDirectFixItemsMarkdown(hist.items, hist.verify, options.isEn),
    );
  }
  sections.push(
    options.isEn
      ? `### Round ${options.currentRound} (remaining defects)`
      : `### 第 ${options.currentRound} 轮（仍存问题）`,
    formatDirectFixItemsMarkdown(
      options.currentItems,
      options.currentVerify,
      options.isEn,
    ),
  );
  return sections.join("\n\n");
}

export async function writeInternalUrl(
  raw: string,
  content: string,
  ctx?: ToolContext,
  kernel?: Kernel,
): Promise<ToolResult | undefined> {
  const parsed = parseInternalUrl(raw);
  if (!parsed) return undefined;

  const { scheme, rest } = parsed;
  const isEn = isEnglishUiLanguage(
    kernel?.services.tryGet<MiraConfigStore>("mira.config.store")?.read().language,
  );

  if (kernel) {
    const handlers = getAllSchemeHandlers(kernel);
    const custom = handlers.find(
      (h) => h.scheme.toLowerCase() === scheme && typeof h.write === "function",
    );
    if (custom?.write) {
      return await custom.write(raw, content, ctx);
    }
  }

  const sessionId =
    typeof ctx?.metadata?.sessionId === "string"
      ? ctx.metadata.sessionId
      : undefined;

  if (scheme === "agent") {
    const agentSvc = kernel?.services.tryGet<AgentService>("agents");
    if (!agentSvc) {
      return {
        content: [
          {
            type: "text",
            text: isEn
              ? "AgentService is not active."
              : "智能体服务（AgentService）未启用。",
          },
        ],
        isError: true,
      };
    }
    const rawTarget = rest.trim().replace(/^\/+|\/+$/g, "");
    if (!rawTarget) {
      return {
        content: [
          {
            type: "text",
            text: isEn
              ? "Usage: write agent://<id-or-name> or write agent://<id-or-name>/fix"
              : "用法：write agent://<id-or-name> 或 write agent://<id-or-name>/fix",
          },
        ],
        isError: true,
      };
    }

    const slashIdx = rawTarget.indexOf("/");
    const target = (slashIdx >= 0 ? rawTarget.slice(0, slashIdx) : rawTarget).trim();
    const endpoint = slashIdx >= 0 ? rawTarget.slice(slashIdx + 1).trim() : "";

    if (
      !target ||
      (endpoint && endpoint !== "fix") ||
      ((target === "lead" || target === "parent") && endpoint)
    ) {
      return {
        content: [
          {
            type: "text",
            text: isEn
              ? `Unsupported agent:// write target "${raw}". Supported: agent://<id-or-name>, agent://lead, or agent://<id-or-name>/fix.`
              : `不支持的 agent:// 写入目标 "${raw}"。支持：agent://<id-or-name>、agent://lead 或 agent://<id-or-name>/fix。`,
          },
        ],
        isError: true,
      };
    }

    const callerAgent = sessionId
      ? agentSvc.getByChildSessionId(sessionId)
      : undefined;

    if (endpoint === "fix") {
      if (!callerAgent) {
        return {
          content: [
            {
              type: "text",
              text: isEn
                ? '`agent://<author>/fix` can only be called by a peer-review subagent (`reviewsPeers: true`); the lead session can message teammates directly via `write("agent://<author>", ...)`.'
                : '`agent://<原作者>/fix` 仅供具备同级评审权限的子代理调用；主控会话请直接通过 `write("agent://<原作者>", ...)` 发送返修指令。',
            },
          ],
          isError: true,
        };
      }

      if (!(await agentSvc.canAgentReviewPeers(callerAgent, ctx?.cwd))) {
        return {
          content: [
            {
              type: "text",
              text: isEn
                ? `Role "${callerAgent.role}" is not permitted to send peer direct-fix requests (requires reviewsPeers: true); report findings via write("agent://lead", ...) or yield instead.`
                : `角色 "${callerAgent.role}" 无权发起同级直返（需角色声明 reviewsPeers: true）；请改用 write("agent://lead", ...) 或 yield 上报主控。`,
            },
          ],
          isError: true,
        };
      }

      const scopeParentId = callerAgent.parentSessionId;
      const lookup = findAgentInSessionTree(
        agentSvc,
        target,
        sessionId,
        scopeParentId,
      );
      if (lookup.denied) {
        return {
          content: [
            {
              type: "text",
              text: isEn
                ? `Access denied: agent "${target}" belongs to a different session tree.`
                : `拒绝访问：智能体 "${target}" 属于不同的会话树。`,
            },
          ],
          isError: true,
        };
      }
      const found = lookup.agent;
      if (!found) {
        return {
          content: [
            {
              type: "text",
              text: isEn
                ? `Agent "${target}" not found.`
                : `未找到智能体 "${target}"。`,
            },
          ],
          isError: true,
        };
      }
      if (found.id === callerAgent.id) {
        return {
          content: [
            {
              type: "text",
              text: isEn
                ? "Cannot send a direct-fix request to yourself."
                : "不能向自身发送同级直返请求。",
            },
          ],
          isError: true,
        };
      }
      if (found.parentSessionId !== callerAgent.parentSessionId) {
        return {
          content: [
            {
              type: "text",
              text: isEn
                ? `Direct-fix target "${found.name}" must belong to the same parent session.`
                : `同级直返目标 "${found.name}" 必须属于同一父会话。`,
            },
          ],
          isError: true,
        };
      }

      const parsedRes = parseDirectFixPayload(content, isEn);
      if (!parsedRes.ok) {
        return {
          content: [{ type: "text", text: parsedRes.error }],
          isError: true,
        };
      }
      const parsedPayload = parsedRes.value;
      const rootId = agentSvc.resolveRootSessionId(callerAgent.parentSessionId);
      const inbox = kernel?.services.tryGet<SessionInboxService>("inbox");

      const directFixEnabled = agentSvc.isDirectFixEnabled(ctx?.cwd);
      const hasReviewRel = agentSvc.hasReviewRelationship(callerAgent, found);
      if (!directFixEnabled || !hasReviewRel) {
        const formattedItems = formatDirectFixItemsMarkdown(
          parsedPayload.items,
          parsedPayload.verify,
          isEn,
        );
        if (inbox) {
          await inbox.enqueue({
            sessionId: callerAgent.parentSessionId,
            kind: "agent.message",
            sourceId: callerAgent.id,
            payload: {
              title: `Peer fix routed to lead: ${callerAgent.name} (${callerAgent.role}) -> ${found.name}`,
              name: callerAgent.name,
              agentId: callerAgent.id,
              childSessionId: callerAgent.childSessionId,
              role: callerAgent.role,
              peerTargetId: found.id,
              peerTargetName: found.name,
              interceptedPeerWrite: true,
              items: parsedPayload.items,
              ...(parsedPayload.verify ? { verify: parsedPayload.verify } : {}),
              body: `[Intended direct-fix for peer "${found.name}" (${found.id}) — ${!directFixEnabled ? "team.directFix.enabled=false" : "no review relationship"}]\n\n${formattedItems}`,
              refUrl: `agent://${callerAgent.id}`,
            },
          });
        }
        await appendTeamStoredEvent(kernel, rootId, {
          at: Date.now(),
          kind: "peer_routed",
          from: callerAgent.name,
          to: found.name,
          summary: !directFixEnabled
            ? isEn
              ? `${callerAgent.name} -> ${found.name} direct-fix disabled; routed to lead`
              : `${callerAgent.name} → ${found.name} 直返已关闭，转交主控统筹`
            : isEn
              ? `${callerAgent.name} -> ${found.name} unreviewed target; routed to lead`
              : `${callerAgent.name} → ${found.name} 未建立评审关联，转交主控统筹`,
          ref: `agent://${callerAgent.name}`,
        });
        return {
          content: [
            {
              type: "text",
              text: !directFixEnabled
                ? isEn
                  ? `Peer direct-fix is disabled (team.directFix.enabled=false); your fix request for "${found.name}" was routed to the lead session inbox.`
                  : `同级直返已关闭（team.directFix.enabled=false）；你发往 "${found.name}" 的返修单已转交主控收件箱统筹裁决。`
                : isEn
                  ? `Direct-fix requires an assigned review relationship (tasks[].reviews) or prior inspection of agent://${found.name}/diff (or /files); your fix request for "${found.name}" was routed to the lead session inbox.`
                  : `发起同级直返需先绑定 tasks[].reviews 或读取过 agent://${found.name}/diff（或 /files）；你发往 "${found.name}" 的返修单已转交主控收件箱统筹裁决。`,
            },
          ],
        };
      }

      const routeReclaimedAuthorToLead = async (): Promise<ToolResult> => {
        const formattedItems = formatDirectFixItemsMarkdown(
          parsedPayload.items,
          parsedPayload.verify,
          isEn,
        );
        if (inbox) {
          await inbox.enqueue({
            sessionId: callerAgent.parentSessionId,
            kind: "agent.message",
            sourceId: callerAgent.id,
            payload: {
              title: isEn
                ? `Author reclaimed — re-dispatch needed: ${callerAgent.name} -> ${found.name}`
                : `作者已回收，需主控重派：${callerAgent.name} → ${found.name}`,
              name: callerAgent.name,
              agentId: callerAgent.id,
              childSessionId: callerAgent.childSessionId,
              role: callerAgent.role,
              peerTargetId: found.id,
              peerTargetName: found.name,
              interceptedPeerWrite: true,
              authorReclaimed: true,
              items: parsedPayload.items,
              ...(parsedPayload.verify ? { verify: parsedPayload.verify } : {}),
              body: isEn
                ? `Author "${found.name}" (${found.id}, status=${found.status}) working copy or session was already reclaimed; please re-dispatch a teammate to apply these fixes:\n\n${formattedItems}`
                : `原作者 "${found.name}"（${found.id}，status=${found.status}）的工作副本或会话已回收；请主控重新派发队员完成以下返修项：\n\n${formattedItems}`,
              refUrl: `agent://${found.id}`,
            },
          });
        }
        await appendTeamStoredEvent(kernel, rootId, {
          at: Date.now(),
          kind: "peer_routed",
          from: callerAgent.name,
          to: found.name,
          summary: isEn
            ? `${found.name} working copy reclaimed; ${callerAgent.name} fix routed to lead`
            : `${found.name} 作者已回收，${callerAgent.name} 返修单已转主控重派`,
          ref: `agent://${found.name}`,
        });
        return {
          content: [
            {
              type: "text",
              text: isEn
                ? `Author working copy was reclaimed; routed to the lead session for re-dispatch (target "${found.name}" is no longer continuable — 作者已回收，已转主控重派).`
                : `作者已回收，已转主控重派（目标 "${found.name}" 当前不可唤醒）。`,
            },
          ],
        };
      };

      if (agentSvc.isAuthorWorkingCopyReclaimed(found)) {
        return await routeReclaimedAuthorToLead();
      }

      const latestFound =
        agentSvc.findAgent(found.id, callerAgent.parentSessionId) ?? found;
      const prevState = latestFound.directFix?.[callerAgent.id];
      const prevRounds = prevState?.rounds ?? 0;

      if (prevRounds >= 2) {
        await agentSvc.markDirectFixEscalated(found.id, callerAgent);
        const escalationMarkdown = formatDirectFixEscalationMarkdown({
          reviewer: callerAgent,
          author: latestFound,
          previousRounds: prevState?.history ?? [],
          currentRound: prevRounds + 1,
          currentItems: parsedPayload.items,
          ...(parsedPayload.verify ? { currentVerify: parsedPayload.verify } : {}),
          isEn,
        });
        if (inbox) {
          await inbox.enqueue({
            sessionId: callerAgent.parentSessionId,
            kind: "agent.message",
            sourceId: callerAgent.id,
            payload: {
              title: `Direct-fix escalation: ${callerAgent.name} -> ${found.name} (round 3)`,
              name: callerAgent.name,
              agentId: callerAgent.id,
              childSessionId: callerAgent.childSessionId,
              role: callerAgent.role,
              peerTargetId: found.id,
              peerTargetName: found.name,
              escalation: "fix_rounds_exceeded",
              rounds: prevRounds + 1,
              previousRounds: prevState?.history ?? [],
              items: parsedPayload.items,
              body: escalationMarkdown,
              refUrl: `agent://${found.id}`,
            },
          });
        }
        await appendTeamStoredEvent(kernel, rootId, {
          at: Date.now(),
          kind: "escalate",
          from: callerAgent.name,
          to: found.name,
          summary: isEn
            ? `${callerAgent.name} -> ${found.name} exceeded 2 direct-fix rounds; escalated to lead`
            : `${callerAgent.name} → ${found.name} 直返超过 2 轮，上交主控裁决`,
          ref: `agent://${found.name}`,
        });
        return {
          content: [
            {
              type: "text",
              text: isEn
                ? `Direct-fix limit (2 rounds) reached for "${found.name}"; round ${prevRounds + 1} with prior round history has been escalated to the lead session for adjudication.`
                : `对 "${found.name}" 的同级直返已达上限（2 轮）；第 ${prevRounds + 1} 轮问题清单连同前序历史已自动上交主控会话裁决。`,
            },
          ],
        };
      }

      const { round } = await agentSvc.recordDirectFixDispatched(
        found.id,
        callerAgent,
        parsedPayload.items,
        parsedPayload.verify,
      );
      const repairOrderText = formatDirectFixRepairOrder({
        reviewerName: callerAgent.name,
        reviewerRole: callerAgent.role,
        round,
        maxRounds: 2,
        items: parsedPayload.items,
        ...(parsedPayload.verify ? { verify: parsedPayload.verify } : {}),
        isEn,
      });
      const ccLine = isEn
        ? `${callerAgent.name} → ${found.name} direct-fix ${parsedPayload.items.length} item(s) (round ${round}/2)`
        : `${callerAgent.name} → ${found.name} 直返 ${parsedPayload.items.length} 项（第 ${round}/2 轮）`;
      const fixAt = Date.now();
      await appendTeamStoredEvent(kernel, rootId, {
        at: fixAt,
        kind: "fix",
        from: callerAgent.name,
        to: found.name,
        summary: ccLine,
        ref: `agent://${found.name}`,
      });
      try {
        await agentSvc.message(found.id, repairOrderText, {
          parentSessionId: scopeParentId,
          fromAgentId: callerAgent.id,
          preserveDirectFix: true,
        });
      } catch {
        await agentSvc.markDirectFixEscalated(found.id, callerAgent);
        return await routeReclaimedAuthorToLead();
      }

      if (inbox) {
        await inbox.enqueue({
          sessionId: callerAgent.parentSessionId,
          kind: "agent.cc",
          sourceId: callerAgent.id,
          payload: {
            title: `${callerAgent.name} → ${found.name}`,
            name: callerAgent.name,
            agentId: callerAgent.id,
            peerTargetId: found.id,
            peerTargetName: found.name,
            round,
            maxRounds: 2,
            itemCount: parsedPayload.items.length,
            summary: ccLine,
            body: ccLine,
            refUrl: `agent://${found.id}`,
          },
        });
      }
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                ok: true,
                directFix: true,
                authorId: found.id,
                authorName: found.name,
                round,
                maxRounds: 2,
                itemCount: parsedPayload.items.length,
              },
              null,
              2,
            ),
          },
        ],
      };
    }

    // Subagent writing to lead/parent -> enqueue agent.message into parent inbox
    if ((target === "lead" || target === "parent") && callerAgent) {
      const inbox = kernel?.services.tryGet<SessionInboxService>("inbox");
      if (inbox) {
        await inbox.enqueue({
          sessionId: callerAgent.parentSessionId,
          kind: "agent.message",
          sourceId: callerAgent.id,
          payload: {
            title: `Message from ${callerAgent.name} (${callerAgent.role})`,
            name: callerAgent.name,
            agentId: callerAgent.id,
            childSessionId: callerAgent.childSessionId,
            role: callerAgent.role,
            body: content,
            refUrl: `agent://${callerAgent.id}`,
          },
        });
      }
      agentSvc.registerWaitingOnLead({
        agentId: callerAgent.id,
        agentName: callerAgent.name,
        parentSessionId: callerAgent.parentSessionId,
        question: content.slice(0, 300),
      });
      return {
        content: [
          {
            type: "text",
            text: isEn
              ? `Delivered message to lead session (${callerAgent.parentSessionId}).`
              : `已向主控会话（${callerAgent.parentSessionId}）投递消息。`,
          },
        ],
      };
    }

    const scopeParentId = callerAgent?.parentSessionId ?? sessionId;
    const lookup = findAgentInSessionTree(
      agentSvc,
      target,
      sessionId,
      scopeParentId,
    );
    if (lookup.denied) {
      return {
        content: [
          {
            type: "text",
            text: isEn
              ? `Access denied: agent "${target}" belongs to a different session tree.`
              : `拒绝访问：智能体 "${target}" 属于不同的会话树。`,
          },
        ],
        isError: true,
      };
    }
    const found = lookup.agent;
    if (!found) {
      return {
        content: [
          {
            type: "text",
            text: isEn ? `Agent "${target}" not found.` : `未找到智能体 "${target}"。`,
          },
        ],
        isError: true,
      };
    }

    // Lateral control plane is owned by the lead session.
    // Subagents may only directly wake their own spawned children; peer messages
    // within the same parent session are intercepted and routed to the lead's inbox.
    if (callerAgent && found.parentSessionId !== callerAgent.childSessionId) {
      if (found.parentSessionId !== callerAgent.parentSessionId) {
        return {
          content: [
            {
              type: "text",
              text: isEn
                ? `Cannot message agent "${found.name}" from another parent session.`
                : `无法从另一个父会话向智能体 "${found.name}" 发送消息。`,
            },
          ],
          isError: true,
        };
      }

      const inbox = kernel?.services.tryGet<SessionInboxService>("inbox");
      if (inbox) {
        await inbox.enqueue({
          sessionId: callerAgent.parentSessionId,
          kind: "agent.message",
          sourceId: callerAgent.id,
          payload: {
            title: `Peer message from ${callerAgent.name} (${callerAgent.role}) -> ${found.name}`,
            name: callerAgent.name,
            agentId: callerAgent.id,
            childSessionId: callerAgent.childSessionId,
            role: callerAgent.role,
            peerTargetId: found.id,
            peerTargetName: found.name,
            interceptedPeerWrite: true,
            body: `[Intended for peer "${found.name}" (${found.id})]\n\n${content}`,
            refUrl: `agent://${callerAgent.id}`,
          },
        });
      }
      await appendTeamStoredEvent(
        kernel,
        agentSvc.resolveRootSessionId(callerAgent.parentSessionId),
        {
          at: Date.now(),
          kind: "peer_routed",
          from: callerAgent.name,
          to: found.name,
          summary: isEn
            ? `${callerAgent.name} -> ${found.name} peer message routed to lead`
            : `${callerAgent.name} → ${found.name} 同级消息已转主控`,
          ref: `agent://${callerAgent.name}`,
        },
      );
      return {
        content: [
          {
            type: "text",
            text: isEn
              ? `Peer subagents cannot wake each other directly; your message for "${found.name}" was routed to the lead session inbox for coordination.`
              : `同级队员不能直接互相唤醒；你发往 "${found.name}" 的消息已转交主控收件箱统筹裁决。`,
          },
        ],
      };
    }

    try {
      const updated = await agentSvc.message(found.id, content, {
        parentSessionId: scopeParentId,
        ...(callerAgent ? { fromAgentId: callerAgent.id } : {}),
      });
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                ok: true,
                agentId: updated.id,
                name: updated.name,
                status: updated.status,
                continuationCount: updated.continuationCount,
              },
              null,
              2,
            ),
          },
        ],
      };
    } catch (err) {
      return {
        content: [
          { type: "text", text: err instanceof Error ? err.message : String(err) },
        ],
        isError: true,
      };
    }
  }

  if (scheme === "contract") {
    return {
      content: [
        {
          type: "text",
          text: isEn
            ? 'contract:// is read-only. Declare or update contracts via write("team://plan", json) under the "contracts" field.'
            : 'contract:// 为只读虚拟地址。请通过 write("team://plan", json) 在 "contracts" 字段中声明或更新契约。',
        },
      ],
      isError: true,
    };
  }

  if (scheme === "team") {
    const cleanTarget = rest.trim().replace(/^\/+|\/+$/g, "");
    const targetEndpoint = cleanTarget
      .split(/[/?:]/, 1)[0]!
      .trim()
      .toLowerCase();
    if (
      targetEndpoint === "roles" ||
      targetEndpoint === "sizing" ||
      targetEndpoint === "guard" ||
      targetEndpoint === "rigor" ||
      targetEndpoint === "timeline"
    ) {
      return {
        content: [
          {
            type: "text",
            text: isEn
              ? `team://${targetEndpoint} is read-only and cannot be modified via write. Only team://plan is writable by the lead session (raise rigor with \`team_mode\` action \`raise_rigor\`; lowering it needs user approval via \`lower_rigor\`; lead guard and locked team-mode switches are user-only controls in the UI or user terminal).`
              : `team://${targetEndpoint} 为只读虚拟地址，不可通过 write 修改。仅 team://plan 支持由主控写入（上调严谨度用 \`team_mode\` 的 \`raise_rigor\`，下调需经 \`lower_rigor\` 由用户批准；主控护栏与锁定的团队模式开关仅限用户在界面或终端操作）。`,
          },
        ],
        isError: true,
      };
    }
    if (cleanTarget.toLowerCase() !== "plan") {
      return {
        content: [
          {
            type: "text",
            text: isEn
              ? `Unsupported team:// write target "${raw}". Supported writable target: team://plan (read-only: team://roles, team://sizing, team://guard, team://rigor, team://timeline).`
              : `不支持的 team:// 写入目标 "${raw}"。支持写入的目标：team://plan（只读地址：team://roles、team://sizing、team://guard、team://rigor、team://timeline）。`,
          },
        ],
        isError: true,
      };
    }
    const teamMode =
      kernel?.services.tryGet<TeamModeService>("teamMode") ??
      kernel?.services.tryGet<TeamModeService>("team.mode");
    if (!teamMode) {
      return {
        content: [
          {
            type: "text",
            text: isEn
              ? "TeamModeService is not active."
              : "团队模式服务（TeamModeService）未启用。",
          },
        ],
        isError: true,
      };
    }
    if (!sessionId) {
      return {
        content: [
          {
            type: "text",
            text: isEn
              ? "Session context is required to write team://plan."
              : "写入 team://plan 需要有效的会话上下文。",
          },
        ],
        isError: true,
      };
    }
    const agentSvc = kernel?.services.tryGet<AgentService>("agents");
    if (agentSvc?.getByChildSessionId(sessionId)) {
      return {
        content: [
          {
            type: "text",
            text: isEn
              ? "Only the root lead session may write team://plan; subagents have read-only access."
              : "仅主控根会话可写入 team://plan；子代理仅拥有只读权限。",
          },
        ],
        isError: true,
      };
    }
    const trimmedContent = content.trim();
    if (!trimmedContent) {
      const cleared = await teamMode.clearPlan(sessionId);
      return {
        content: [{ type: "text", text: JSON.stringify(cleared, null, 2) }],
      };
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(trimmedContent);
    } catch (err) {
      return {
        content: [
          {
            type: "text",
            text: isEn
              ? `Invalid JSON for team://plan: ${err instanceof Error ? err.message : String(err)}`
              : `team://plan 的 JSON 格式无效：${err instanceof Error ? err.message : String(err)}`,
          },
        ],
        isError: true,
      };
    }
    try {
      const view = await teamMode.setPlan(sessionId, parsedJson);
      const threadIds = view.threads.map((t) => t.id);
      const bindingHint =
        threadIds.length > 0
          ? isEn
            ? `Bind dispatched teammates to these outcome threads via task.tasks[].thread (${threadIds.join(", ")}) or matching task.tasks[].name.`
            : `派发队员时可通过 task.tasks[].thread（${threadIds.join(", ")}）或一致的 task.tasks[].name 绑定对应成果主线。`
          : undefined;
      const contractsList = view.plan?.contracts ?? [];
      const contractRefs = contractsList.map(
        (c) => `contract://${c.id}@${c.version}`,
      );
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                ok: true,
                ...(bindingHint ? { bindingHint } : {}),
                contractsCount: contractsList.length,
                ...(contractRefs.length > 0 ? { contractRefs } : {}),
                ...view,
              },
              null,
              2,
            ),
          },
        ],
      };
    } catch (err) {
      return {
        content: [
          {
            type: "text",
            text: err instanceof Error ? err.message : String(err),
          },
        ],
        isError: true,
      };
    }
  }

  if (scheme === "proc") {
    const trimmed = rest.trim();
    const killMatch = /^(.+)\/kill$/i.exec(trimmed);
    if (!killMatch) {
      return {
        content: [
          {
            type: "text",
            text: isEn
              ? `Unsupported proc:// write target "${raw}". Supported: proc://<id>/kill.`
              : `不支持的 proc:// 写入目标 "${raw}"。支持：proc://<id>/kill。`,
          },
        ],
        isError: true,
      };
    }
    const targetId = killMatch[1]!.trim();
    const agentSvc = kernel?.services.tryGet<AgentService>("agents");
    if (agentSvc) {
      const agentLookup = findAgentInOwnedSubtree(
        agentSvc,
        targetId,
        sessionId,
      );
      if (agentLookup.denied) {
        return {
          content: [
            {
              type: "text",
              text: isEn
                ? `Access denied: you may only terminate your own descendant agents (cannot kill sibling, ancestor, or foreign agent "${targetId}").`
                : `拒绝访问：你只能终止自己的下级智能体（不能终止同级、上级或其他会话的智能体 "${targetId}"）。`,
            },
          ],
          isError: true,
        };
      }
      if (agentLookup.agent) {
        const reason = content.trim() || undefined;
        const killed = await agentSvc.kill(agentLookup.agent.id, {
          by: "lead",
          trigger: "proc_kill",
          ...(reason ? { reason } : {}),
        });
        const reasonDesc = reason ? `原因：${reason}` : "未填写原因";
        const reasonDescEn = reason ? `reason: ${reason}` : "no reason provided";
        return {
          content: [
            {
              type: "text",
              text: isEn
                ? `Killed agent ${killed.name} (${killed.id}) by lead (${reasonDescEn}).`
                : `已由主控终止智能体 ${killed.name}（${killed.id}；${reasonDesc}）。`,
            },
          ],
        };
      }
    }
    const bashMgr = kernel?.services.tryGet<BashJobManager>("bashJobs");
    if (bashMgr) {
      const jobLookup = findJobInOwnedSubtree(bashMgr, targetId, sessionId, agentSvc);
      if (jobLookup.denied) {
        return {
          content: [
            {
              type: "text",
              text: isEn
                ? `Access denied: you may only terminate your own jobs or your descendants' jobs (cannot kill sibling, ancestor, or foreign job "${targetId}").`
                : `拒绝访问：你只能终止自己或下级智能体的后台任务（不能终止同级、上级或其他会话的任务 "${targetId}"）。`,
            },
          ],
          isError: true,
        };
      }
      if (jobLookup.job) {
        const killedJob = bashMgr.killJob(jobLookup.job.id, jobLookup.job.sessionId);
        if (killedJob) {
          return {
            content: [
              {
                type: "text",
                text: isEn
                  ? `Killed background job ${jobLookup.job.id}.`
                  : `已终止后台任务 ${jobLookup.job.id}。`,
              },
            ],
          };
        }
      }
    }
    return {
      content: [
        {
          type: "text",
          text: isEn
            ? `Process "${targetId}" not found.`
            : `未找到进程 "${targetId}"。`,
        },
      ],
      isError: true,
    };
  }

  return {
    content: [
      {
        type: "text",
        text: isEn
          ? `Internal URL scheme "${scheme}://" does not support write.`
          : `内部 URL 协议 "${scheme}://" 不支持写入。`,
      },
    ],
    isError: true,
  };
}

/**
 * Extracts plain text from a virtual URL so `grep` can search `proc://spill/...`,
 * `git://diff`, `session://...`, `issue://...`, `pr://...`, etc.
 */
export async function readVirtualUrlText(
  raw: string,
  ctx?: ToolContext,
  kernel?: Kernel,
): Promise<VirtualUrlTextSnapshot | undefined> {
  const parsed = parseInternalUrl(raw);
  if (!parsed) return undefined;

  if (parsed.scheme === "proc") {
    const trimmed = parsed.rest.trim();
    if (trimmed.startsWith("spill/")) {
      const spillId = trimmed.slice("spill/".length).replace(/:[0-9,\-]+$/, "");
      const loaded = defaultOutputSpillStore.readSpill(spillId);
      if (loaded) {
        return {
          displayPath: `proc://spill/${spillId}`,
          text: loaded.text,
        };
      }
    }
  }

  if (kernel) {
    const handlers = getAllSchemeHandlers(kernel);
    const custom = handlers.find(
      (h) => h.scheme.toLowerCase() === parsed.scheme,
    );
    if (custom && "readText" in custom && typeof custom.readText === "function") {
      const snap = await custom.readText(raw, ctx);
      if (snap) return snap;
    }
  }

  const res = await readInternalUrl(raw, ctx, kernel);
  if (!res || res.isError) return undefined;
  const textBlocks = res.content
    .filter((b): b is { readonly type: "text"; readonly text: string } => b.type === "text")
    .map((b) => b.text);
  if (textBlocks.length === 0) return undefined;
  return {
    displayPath: raw.trim(),
    text: textBlocks.join("\n"),
  };
}
