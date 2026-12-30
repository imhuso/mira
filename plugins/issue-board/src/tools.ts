import {
  type IssueDetail,
  type IssueProvider,
  type IssueScope,
} from "@mira/issue-api";
import type {
  ToolCall,
  ToolContext,
  ToolDefinition,
  ToolProvider,
  ToolResult,
} from "@mira/tool-api";
import type { ClaimEngine, ClaimRecord } from "./claims.ts";
import {
  acquireClaimWithBridge,
  claimTargetForIssue,
  getActiveClaimWithBridge,
  listClaimsWithBridge,
  releaseClaimWithBridge,
  type BridgedClaimResult,
} from "./claim-bridge.ts";
import type { IssueProviderSource } from "./registry.ts";

export const ISSUE_BOARD_TOOL_PROVIDER_ID = "plugin.issue-board.tools";
export const LEGACY_GITHUB_CLAIM_TOOL_NAME = "github_issue_claim";

export const ISSUE_CLAIM_TOOL_DEFINITION: ToolDefinition = {
  name: "issue_claim",
  description:
    "Inspect, acquire, hand over, or release an issue claim lock (`status`, `acquire`, `handover`, `release`).",
  inputSchema: {
    type: "object",
    required: ["action"],
    properties: {
      action: {
        type: "string",
        enum: ["status", "acquire", "handover", "release"],
      },
      id: { type: "string", description: "Issue id, e.g. github:owner/repo#12" },
      issueId: { type: "string" },
      issueNumber: { type: "integer" },
      provider: { type: "string" },
      paths: {
        type: "string",
        description: "Comma-separated path prefixes touched by this issue.",
      },
      worktree: { type: "string" },
      branch: { type: "string" },
      allowOverlap: {
        type: "string",
        description: "Reason when touching only shared registry/i18n files.",
      },
      ignoreBlocked: { type: "string" },
      ignoreParent: { type: "string" },
      force: { type: "boolean" },
      takeover: { type: "boolean" },
      fromToken: { type: "string" },
      token: { type: "string" },
      cwd: { type: "string" },
    },
  },
  annotations: {
    title: "Issue Claim",
    readOnlyHint: false,
  },
  display: {
    title: { "zh-CN": "需求认领", en: "Issue Claim" },
    actionArg: "action",
    actions: {
      status: {
        verb: { "zh-CN": "已查询", en: "Checked" },
        runningVerb: { "zh-CN": "查询中", en: "Checking" },
        label: { "zh-CN": "查看状态", en: "Check status" },
      },
      acquire: {
        verb: { "zh-CN": "已认领", en: "Claimed" },
        runningVerb: { "zh-CN": "认领中", en: "Claiming" },
        label: { "zh-CN": "认领需求", en: "Claim issue" },
      },
      handover: {
        verb: { "zh-CN": "已交接", en: "Handed over" },
        runningVerb: { "zh-CN": "交接中", en: "Handing over" },
        label: { "zh-CN": "交接认领", en: "Handover claim" },
      },
      release: {
        verb: { "zh-CN": "已释放", en: "Released" },
        runningVerb: { "zh-CN": "释放中", en: "Releasing" },
        label: { "zh-CN": "释放认领", en: "Release claim" },
      },
    },
    summaryArgs: ["issueNumber", "branch"],
    args: {
      action: {
        label: { "zh-CN": "操作", en: "Action" },
        valueLabels: {
          status: { "zh-CN": "查看状态", en: "Check status" },
          acquire: { "zh-CN": "认领需求", en: "Claim issue" },
          handover: { "zh-CN": "交接认领", en: "Handover claim" },
          release: { "zh-CN": "释放认领", en: "Release claim" },
        },
      },
      issueNumber: {
        label: { "zh-CN": "需求", en: "Issue" },
        prefix: "#",
        monospace: true,
      },
      branch: { label: { "zh-CN": "分支", en: "Branch" }, monospace: true },
      paths: { label: { "zh-CN": "涉及路径", en: "Paths" }, monospace: true },
      worktree: { label: { "zh-CN": "工作树", en: "Worktree" }, monospace: true },
      allowOverlap: {
        label: { "zh-CN": "允许重叠原因", en: "Overlap reason" },
      },
      ignoreBlocked: {
        label: { "zh-CN": "跳过阻塞原因", en: "Unblock reason" },
      },
      ignoreParent: {
        label: { "zh-CN": "放行总纲原因", en: "Parent issue reason" },
      },
      force: { label: { "zh-CN": "强制执行", en: "Force" } },
      cwd: { label: { "zh-CN": "工作目录", en: "Directory" }, monospace: true },
    },
  },
  toolClass: (input) => (input.action === "status" ? "read-only" : "network"),
};

export interface IssueBoardToolDeps {
  readonly source: IssueProviderSource;
  readonly claims: ClaimEngine;
  readonly holderName: () => string;
  readonly resolveSessionId?: (sessionId: string) => string;
  readonly reportWorktree?: (sessionId: string, worktreePath: string) => Promise<void>;
}

function parsePaths(raw: unknown): string[] | undefined {
  const items: string[] = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === "string") items.push(...item.split(","));
    }
  } else if (typeof raw === "string") {
    items.push(...raw.split(","));
  }
  const paths: string[] = [];
  const seen = new Set<string>();
  for (const entry of items) {
    const cleaned = entry
      .trim()
      .replace(/^\.\//, "")
      .replace(/\/+$/, "");
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    paths.push(cleaned);
  }
  return paths.length > 0 ? paths : undefined;
}

function parseClaimKey(key: string): {
  readonly repoSlug?: string;
  readonly issueNumber?: number;
} {
  const match = /^(.+)#(\d+)$/.exec(key.trim());
  if (!match) {
    return {};
  }
  const repoSlug = match[1]!.trim().replace(/^github:/, "");
  const issueNumber = Number(match[2]);
  return {
    repoSlug,
    ...(Number.isInteger(issueNumber) && issueNumber > 0 ? { issueNumber } : {}),
  };
}

interface LegacyClaimRecord {
  readonly issueNumber: number;
  readonly repoSlug: string;
  readonly mode: "local" | "remote";
  readonly ownerToken: string;
  readonly holderLabel: string;
  readonly sessionId: string;
  readonly worktree?: string;
  readonly branch?: string;
  readonly paths?: readonly string[];
  readonly acquiredAt: string;
  readonly since: string;
  readonly commitSha?: string;
  readonly objectType?: "commit" | "tag";
  readonly tool?: string;
  readonly host?: string;
  readonly expiresAt?: string;
  readonly takeoverFrom?: string;
  readonly kind: "work" | "triage";
}

function legacyClaim(claim: ClaimRecord): LegacyClaimRecord {
  const parsed = parseClaimKey(claim.key);
  const legacyMode = claim.mode === "git-ref" ? "remote" : "local";
  return {
    issueNumber: parsed.issueNumber ?? 0,
    repoSlug: parsed.repoSlug ?? claim.providerId,
    mode: legacyMode,
    ownerToken: claim.ownerToken,
    holderLabel: claim.holder,
    sessionId: claim.sessionId,
    ...(claim.worktree ? { worktree: claim.worktree } : {}),
    ...(claim.branch ? { branch: claim.branch } : {}),
    ...(claim.paths && claim.paths.length > 0 ? { paths: [...claim.paths] } : {}),
    acquiredAt: claim.acquiredAt,
    since: claim.since ?? claim.acquiredAt,
    ...(claim.commitSha ? { commitSha: claim.commitSha } : {}),
    ...(claim.objectType ? { objectType: claim.objectType } : {}),
    ...(claim.tool ? { tool: claim.tool } : {}),
    ...(claim.host ? { host: claim.host } : {}),
    ...(legacyMode === "remote" && claim.expiresAt
      ? { expiresAt: claim.expiresAt }
      : {}),
    ...(claim.takeoverFrom ? { takeoverFrom: claim.takeoverFrom } : {}),
    kind: claim.kind ?? "work",
  };
}

function legacyCode(code: string): string {
  if (code === "claim_error" || code === "REMOTE_ERROR") {
    return "REMOTE_ERROR";
  }
  return code.toUpperCase();
}

function legacyResult(result: BridgedClaimResult): Record<string, unknown> {
  const {
    claim,
    previousClaim,
    conflictHolder,
    takenOverFrom,
    extra,
    mode: _mode,
    code,
    ...rest
  } = result;
  return {
    ...extra,
    ...rest,
    ...(code ? { code: legacyCode(code) } : {}),
    ...(claim ? { claim: legacyClaim(claim) } : {}),
    ...(conflictHolder ? { conflictHolder: legacyClaim(conflictHolder) } : {}),
    ...((takenOverFrom ?? (claim?.takeoverFrom ? previousClaim : undefined))
      ? {
          takenOverFrom: legacyClaim(
            (takenOverFrom ?? previousClaim)!,
          ),
        }
      : {}),
  };
}

function formatHoldDuration(sinceIso: string, nowMs = Date.now()): string {
  const parsed = Date.parse(sinceIso);
  if (!Number.isFinite(parsed)) return "just now";
  const diffMin = Math.max(0, Math.floor((nowMs - parsed) / 60_000));
  if (diffMin < 1) return "just now";
  if (diffMin < 60) return `${diffMin}m`;
  const hours = Math.floor(diffMin / 60);
  const remMin = diffMin % 60;
  if (hours < 24) {
    return remMin > 0 ? `${hours}h ${remMin}m` : `${hours}h`;
  }
  const days = Math.floor(hours / 24);
  return `${days}d`;
}

function formatClaimLine(claim: LegacyClaimRecord): string {
  const parts = [
    `#${claim.issueNumber}`,
    `holder=${claim.holderLabel}`,
    `session=${claim.sessionId}`,
    `mode=${claim.mode}`,
    `kind=${claim.kind}`,
    `held=${formatHoldDuration(claim.since)}`,
  ];
  if (claim.branch) parts.push(`branch=${claim.branch}`);
  if (claim.worktree) parts.push(`worktree=${claim.worktree}`);
  if (claim.paths && claim.paths.length > 0) {
    parts.push(`paths=${claim.paths.join(",")}`);
  }
  return parts.join(" · ");
}

export function createIssueBoardToolProvider(
  deps: IssueBoardToolDeps,
): ToolProvider {
  return {
    id: ISSUE_BOARD_TOOL_PROVIDER_ID,
    listTools(): readonly ToolDefinition[] {
      return [ISSUE_CLAIM_TOOL_DEFINITION];
    },
    async callTool(call: ToolCall, ctx?: ToolContext): Promise<ToolResult> {
      if (
        call.name !== ISSUE_CLAIM_TOOL_DEFINITION.name &&
        call.name !== LEGACY_GITHUB_CLAIM_TOOL_NAME
      ) {
        return {
          content: [{ type: "text", text: `Unknown tool: ${call.name}` }],
          isError: true,
        };
      }
      const args = call.arguments;
      const effectiveCwd =
        (typeof args.cwd === "string" && args.cwd.trim()
          ? args.cwd.trim()
          : undefined) ?? ctx?.cwd;
      if (!effectiveCwd) {
        return {
          content: [
            {
              type: "text",
              text: "Missing project directory; cannot operate on issue claims.",
            },
          ],
          isError: true,
        };
      }
      const action =
        typeof args.action === "string" ? args.action.trim().toLowerCase() : "";
      if (
        action !== "status" &&
        action !== "acquire" &&
        action !== "handover" &&
        action !== "release"
      ) {
        return {
          content: [
            {
              type: "text",
              text: "Invalid action: must be status, acquire, handover, or release.",
            },
          ],
          isError: true,
        };
      }
      const scope: IssueScope = { cwd: effectiveCwd };
      const providerId =
        typeof args.provider === "string" && args.provider.trim()
          ? args.provider.trim()
          : undefined;
      const rawId =
        (typeof args.id === "string" && args.id.trim()) ||
        (typeof args.issueId === "string" && args.issueId.trim()) ||
        (args.issueNumber !== undefined ? String(args.issueNumber) : "");
      const rawSessionId =
        typeof ctx?.metadata?.sessionId === "string" &&
        ctx.metadata.sessionId.trim()
          ? ctx.metadata.sessionId.trim()
          : "cli-session";
      const sessionId = deps.resolveSessionId
        ? deps.resolveSessionId(rawSessionId)
        : rawSessionId;
      if (!rawId) {
        if (action === "status") {
          const active = (
            await listClaimsWithBridge(deps.source, deps.claims, scope)
          ).map(legacyClaim);
          const summary =
            active.length === 0
              ? "No active claims."
              : active.map((claim) => `- ${formatClaimLine(claim)}`).join("\n");
          return {
            content: [
              { type: "text", text: summary },
              {
                type: "json",
                data: {
                  repo: active[0]?.repoSlug ?? "",
                  claimMode: active[0]?.mode ?? "local",
                  claims: active,
                },
              },
            ],
          };
        }
        return {
          content: [{ type: "text", text: "Missing issue number or identifier." }],
          isError: true,
        };
      }
      let provider: IssueProvider;
      let resolvedScope: IssueScope;
      let detail: IssueDetail;
      try {
        const resolved = await deps.source.getIssue(scope, providerId, rawId);
        provider = resolved.provider;
        resolvedScope = resolved.scope;
        detail = resolved.detail;
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: `Failed to read issue ${rawId}: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          isError: true,
        };
      }
      const target = await claimTargetForIssue(provider, resolvedScope, detail);
      const parsedDetailKey = parseClaimKey(detail.ref.key);
      const issueNumber =
        parsedDetailKey.issueNumber ??
        (Number(rawId.replace(/^#/, "")) || undefined);
      if (action === "status") {
        const claim = await getActiveClaimWithBridge(
          deps.claims,
          provider,
          resolvedScope,
          detail.ref.key,
          target,
        );
        const repoSlug = parsedDetailKey.repoSlug ?? detail.ref.key;
        const claimMode =
          claim?.mode === "git-ref"
            ? "remote"
            : claim
              ? "local"
              : target.mechanism === "git-ref"
                ? "remote"
                : "local";
        if (!claim) {
          return {
            content: [
              {
                type: "text",
                text: `Issue #${issueNumber ?? detail.ref.key} is currently unclaimed (policy mode: ${claimMode}).`,
              },
              {
                type: "json",
                data: {
                  repo: repoSlug,
                  issueNumber: issueNumber ?? 0,
                  claimMode,
                  claimed: false,
                  claim: null,
                },
              },
            ],
          };
        }
        const legacy = legacyClaim(claim);
        const ownedByCurrent = claim.sessionId === sessionId;
        return {
          content: [
            {
              type: "text",
              text: `${formatClaimLine(legacy)} (${ownedByCurrent ? "held by current session" : "held by another session/device"})`,
            },
            {
              type: "json",
              data: {
                repo: repoSlug,
                issueNumber: issueNumber ?? legacy.issueNumber,
                claimMode,
                claimed: true,
                ownedByCurrentSession: ownedByCurrent,
                claim: legacy,
              },
            },
          ],
        };
      }
      if (action === "release") {
        const force = args.force === true;
        const token =
          (typeof args.token === "string" && args.token.trim()) ||
          (typeof args.fromToken === "string" && args.fromToken.trim()) ||
          undefined;
        const result = await releaseClaimWithBridge(
          deps.claims,
          provider,
          resolvedScope,
          detail.ref.key,
          target,
          {
            ...(force ? { force: true } : { sessionId }),
            ...(token ? { ownerToken: token } : {}),
          },
        );
        const json = legacyResult(result);
        return {
          content: [
            { type: "text", text: result.message },
            { type: "json", data: json },
          ],
          ...(result.ok ? {} : { isError: true }),
        };
      }
      if (action === "acquire" && !provider.writeClaim) {
        const checked = await provider.checkStart?.(resolvedScope, detail.ref.key, {
          action: "claim",
          cwd: resolvedScope.cwd,
          sessionId,
          ...(typeof args.ignoreBlocked === "string" && args.ignoreBlocked.trim()
            ? { ignoreBlocked: true }
            : {}),
          ...(typeof args.ignoreParent === "string" && args.ignoreParent.trim()
            ? { ignoreParent: true }
            : {}),
          ...(args.force === true ? { forceClaim: true } : {}),
          ...(typeof args.allowOverlap === "string" && args.allowOverlap.trim()
            ? { allowOverlap: args.allowOverlap.trim() }
            : {}),
          ...(parsePaths(args.paths) ? { paths: parsePaths(args.paths)! } : {}),
        });
        if (checked && !checked.ok) {
          const code = checked.code ? legacyCode(checked.code) : undefined;
          return {
            content: [
              { type: "text", text: checked.message ?? "Issue did not pass claim check." },
              {
                type: "json",
                data: {
                  ok: false,
                  ...(code ? { code } : {}),
                  message: checked.message ?? "Issue did not pass claim check.",
                },
              },
            ],
            isError: true,
          };
        }
      }
      const paths = parsePaths(args.paths);
      const worktree =
        typeof args.worktree === "string" && args.worktree.trim()
          ? args.worktree.trim()
          : effectiveCwd;
      const branch =
        typeof args.branch === "string" && args.branch.trim()
          ? args.branch.trim()
          : undefined;
      const fromToken =
        (typeof args.fromToken === "string" && args.fromToken.trim()) ||
        (typeof args.token === "string" && args.token.trim()) ||
        undefined;
      const result = await acquireClaimWithBridge(
        deps.claims,
        provider,
        resolvedScope,
        detail.ref.key,
        target,
        {
          sessionId,
          holder: deps.holderName(),
          ...(action === "handover"
            ? { handover: true }
            : {}),
          ...(fromToken ? { fromToken } : {}),
          ...(args.force === true ? { force: true } : {}),
          ...(args.takeover === true ? { takeover: true } : {}),
          worktree,
          ...(branch ? { branch } : {}),
          ...(paths ? { paths } : {}),
          ...(typeof args.allowOverlap === "string" && args.allowOverlap.trim()
            ? { allowOverlap: args.allowOverlap.trim() }
            : {}),
          ...(typeof args.ignoreBlocked === "string" && args.ignoreBlocked.trim()
            ? { ignoreBlocked: args.ignoreBlocked.trim() }
            : {}),
          ...(typeof args.ignoreParent === "string" && args.ignoreParent.trim()
            ? { ignoreParent: args.ignoreParent.trim() }
            : {}),
          leaseMinutes: provider.claimLeaseMinutes?.("work"),
          kind: "work",
        },
      );
      if (
        result.ok &&
        result.claim &&
        !provider.writeClaim &&
        provider.capabilities.edit
      ) {
        await provider
          .update?.(resolvedScope, detail.ref.key, { assignee: deps.holderName() })
          .catch(() => undefined);
      }
      if (result.ok && sessionId && worktree) {
        await deps.reportWorktree?.(sessionId, worktree).catch(() => undefined);
      }
      const json = legacyResult(result);
      return {
        content: [
          { type: "text", text: result.message },
          { type: "json", data: json },
        ],
        ...(result.ok ? {} : { isError: true }),
      };
    },
  };
}
