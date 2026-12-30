import {
  type ToolCall,
  type ToolContext,
  type ToolDefinition,
  type ToolProvider,
  type ToolResult,
} from "@mira/tool-api";
import {
  claimKindOf,
  formatHoldDuration,
  parsePathsInput,
  type GithubClaimEngine,
  type IssueClaimRecord,
  type ParsedRepo,
} from "./claims.ts";
import type { ExternalReviewResult } from "./external-review.ts";
import type { GithubIssueWorkflowPolicy } from "./policy.ts";

export const GITHUB_ISSUES_TOOL_PROVIDER_ID = "plugin.github-issues.tools";

export const GITHUB_CLAIM_TOOL_DEFINITION: ToolDefinition = {
  name: "github_issue_claim",
  description:
    "Inspect, acquire, hand over, or release a GitHub Issue claim lock (`status`, `acquire`, `handover`, `release`).",
  inputSchema: {
    type: "object",
    required: ["action"],
    properties: {
      action: {
        type: "string",
        enum: ["status", "acquire", "handover", "release"],
      },
      issueNumber: { type: "integer" },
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
      cwd: { type: "string" },
    },
  },
  annotations: {
    title: "GitHub Issue Claim",
    readOnlyHint: false,
  },
  display: {
    title: { "zh-CN": "Issue 认领", en: "Issue Claim" },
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
        label: { "zh-CN": "认领 Issue", en: "Claim issue" },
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
          acquire: { "zh-CN": "认领 Issue", en: "Claim issue" },
          handover: { "zh-CN": "交接认领", en: "Handover claim" },
          release: { "zh-CN": "释放认领", en: "Release claim" },
        },
      },
      issueNumber: {
        label: { "zh-CN": "Issue", en: "Issue" },
        prefix: "#",
        monospace: true,
      },
      branch: {
        label: { "zh-CN": "分支", en: "Branch" },
        monospace: true,
      },
      paths: {
        label: { "zh-CN": "涉及路径", en: "Paths" },
        monospace: true,
      },
      worktree: {
        label: { "zh-CN": "工作树", en: "Worktree" },
        monospace: true,
      },
      allowOverlap: {
        label: { "zh-CN": "允许重叠原因", en: "Overlap reason" },
      },
      ignoreBlocked: {
        label: { "zh-CN": "跳过阻塞原因", en: "Unblock reason" },
      },
      ignoreParent: {
        label: { "zh-CN": "放行总纲原因", en: "Parent issue reason" },
      },
      force: {
        label: { "zh-CN": "强制执行", en: "Force" },
      },
      cwd: {
        label: { "zh-CN": "工作目录", en: "Directory" },
        monospace: true,
      },
    },
  },
  toolClass: (input) =>
    input.action === "status" ? "read-only" : "network",
};

export const GITHUB_OVERLAP_TOOL_DEFINITION: ToolDefinition = {
  name: "github_issue_overlap",
  description:
    "Check whether candidate file or directory prefixes overlap with open Pull Requests or other active local git worktrees before starting parallel work.",
  inputSchema: {
    type: "object",
    required: ["paths"],
    properties: {
      paths: {
        type: "string",
        description:
          "Comma-separated file or directory path prefixes to check (e.g. `src/auth,src/api`).",
      },
      excludeWorktree: {
        type: "string",
        description: "Optional worktree path to exclude from local comparison.",
      },
      cwd: {
        type: "string",
        description: "Optional repository/worktree directory.",
      },
    },
  },
  annotations: {
    title: "GitHub Path Overlap Check",
    readOnlyHint: true,
  },
  display: {
    title: { "zh-CN": "路径冲突检查", en: "Path Overlap Check" },
    verb: { "zh-CN": "已检查", en: "Checked" },
    runningVerb: { "zh-CN": "检查中", en: "Checking" },
    summaryArgs: ["paths"],
    args: {
      paths: {
        label: { "zh-CN": "检查路径", en: "Paths" },
        monospace: true,
      },
      excludeWorktree: {
        label: { "zh-CN": "排除工作树", en: "Exclude worktree" },
        monospace: true,
      },
      cwd: {
        label: { "zh-CN": "工作目录", en: "Directory" },
        monospace: true,
      },
    },
  },
  toolClass: "read-only",
};

export const GITHUB_REVIEW_SUBMIT_TOOL_DEFINITION: ToolDefinition = {
  name: "github_review_submit",
  description:
    "Submit the structured review verdict for the external GitHub issue bound to this read-only review session. Applies the verdict (writes the trusted spec block and pending label when accepted, or applies the rejection label and comment when duplicate/invalid/harmful) and persists the review state.",
  inputSchema: {
    type: "object",
    required: ["verdict", "summary"],
    properties: {
      verdict: {
        type: "string",
        enum: ["accepted", "invalid", "duplicate", "harmful"],
        description: "Structured review verdict.",
      },
      summary: {
        type: "string",
        description: "Concise review conclusion explaining the verdict.",
      },
      duplicateOf: {
        type: "integer",
        description: "Duplicate target issue number when verdict is 'duplicate'.",
      },
      risk: {
        type: "string",
        enum: ["low", "medium", "high"],
        description: "Risk level when verdict is 'accepted'.",
      },
      scope: {
        type: "string",
        enum: ["small", "medium", "large"],
        description: "Change scope when verdict is 'accepted'.",
      },
      goal: {
        type: "string",
        description: "Normalized requirement goal when verdict is 'accepted'.",
      },
      inScope: {
        type: "array",
        items: { type: "string" },
        description: "Normalized in-scope items when verdict is 'accepted'.",
      },
      acceptance: {
        type: "array",
        items: { type: "string" },
        description: "Normalized acceptance criteria when verdict is 'accepted'.",
      },
    },
  },
  annotations: {
    title: "Submit External Issue Review Verdict",
    readOnlyHint: true,
  },
  display: {
    title: { "zh-CN": "提交评审裁决", en: "Submit Review Verdict" },
    verb: { "zh-CN": "已提交裁决", en: "Submitted verdict" },
    runningVerb: { "zh-CN": "提交裁决中", en: "Submitting verdict" },
    summaryArgs: ["verdict", "duplicateOf"],
    args: {
      verdict: {
        label: { "zh-CN": "裁决", en: "Verdict" },
        valueLabels: {
          accepted: { "zh-CN": "通过", en: "Accepted" },
          invalid: { "zh-CN": "无效", en: "Invalid" },
          duplicate: { "zh-CN": "重复", en: "Duplicate" },
          harmful: { "zh-CN": "有害", en: "Harmful" },
        },
      },
      summary: {
        label: { "zh-CN": "结论摘要", en: "Summary" },
      },
      duplicateOf: {
        label: { "zh-CN": "重复目标", en: "Duplicate of" },
        prefix: "#",
        monospace: true,
      },
      risk: {
        label: { "zh-CN": "风险等级", en: "Risk" },
      },
      scope: {
        label: { "zh-CN": "改动范围", en: "Scope" },
      },
      goal: {
        label: { "zh-CN": "规范目标", en: "Goal" },
      },
    },
  },
  toolClass: "read-only",
};

export interface GithubToolProviderDeps {
  readonly engine: GithubClaimEngine;
  readonly resolveRepo: (cwd?: string) => ParsedRepo | null;
  readonly getEffectivePolicy: (
    repoSlug?: string,
  ) => Promise<GithubIssueWorkflowPolicy>;
  /** When issue-board is active it owns `issue_claim`, so the legacy tool is not advertised. */
  readonly issueBoardActive?: () => boolean;
  readonly getIssueLabels: (
    repoSlug: string,
    issueNumber: number,
  ) => Promise<readonly string[] | undefined>;
  readonly onClaimMutated?: (
    repo: ParsedRepo,
    issueNumber: number,
    action: "acquire" | "handover" | "release",
    claim?: IssueClaimRecord,
    sessionId?: string,
  ) => Promise<void>;
  readonly submitExternalReviewVerdict?: (
    sessionId: string,
    result: ExternalReviewResult,
  ) => Promise<{
    readonly ok: boolean;
    readonly message: string;
    readonly data?: Readonly<Record<string, unknown>>;
  }>;
}

function formatClaimLine(claim: IssueClaimRecord): string {
  const parts = [
    `#${claim.issueNumber}`,
    `holder=${claim.holderLabel}`,
    `session=${claim.sessionId}`,
    `mode=${claim.mode}`,
    `kind=${claimKindOf(claim)}`,
    `held=${formatHoldDuration(claim.since)}`,
  ];
  if (claim.branch) parts.push(`branch=${claim.branch}`);
  if (claim.worktree) parts.push(`worktree=${claim.worktree}`);
  if (claim.paths && claim.paths.length > 0) {
    parts.push(`paths=${claim.paths.join(",")}`);
  }
  return parts.join(" · ");
}

export function createGithubIssuesToolProvider(
  deps: GithubToolProviderDeps,
): ToolProvider {
  return {
    id: GITHUB_ISSUES_TOOL_PROVIDER_ID,
    listTools(): readonly ToolDefinition[] {
      return [
        ...(deps.issueBoardActive?.() ? [] : [GITHUB_CLAIM_TOOL_DEFINITION]),
        GITHUB_OVERLAP_TOOL_DEFINITION,
        GITHUB_REVIEW_SUBMIT_TOOL_DEFINITION,
      ];
    },
    async callTool(call: ToolCall, ctx?: ToolContext): Promise<ToolResult> {
      const args = call.arguments;
      const effectiveCwd =
        (typeof args.cwd === "string" && args.cwd.trim()
          ? args.cwd.trim()
          : undefined) ?? ctx?.cwd;

      if (call.name === GITHUB_REVIEW_SUBMIT_TOOL_DEFINITION.name) {
        if (!deps.submitExternalReviewVerdict) {
          return {
            content: [
              {
                type: "text",
                text: "External issue review verdict submission is not enabled in this environment.",
              },
            ],
            isError: true,
          };
        }
        const rawSessionId =
          typeof ctx?.metadata?.sessionId === "string"
            ? ctx.metadata.sessionId.trim()
            : "";
        if (!rawSessionId) {
          return {
            content: [
              {
                type: "text",
                text: "Missing session context; cannot submit review verdict.",
              },
            ],
            isError: true,
          };
        }
        const rootSessionId =
          deps.engine.resolveSessionOwnerId(rawSessionId) ?? rawSessionId;
        const verdict = args.verdict;
        if (
          verdict !== "accepted" &&
          verdict !== "invalid" &&
          verdict !== "duplicate" &&
          verdict !== "harmful"
        ) {
          return {
            content: [
              {
                type: "text",
                text: 'Invalid verdict: must be "accepted", "invalid", "duplicate", or "harmful".',
              },
            ],
            isError: true,
          };
        }
        const summary =
          typeof args.summary === "string" ? args.summary.trim() : "";
        if (!summary) {
          return {
            content: [
              { type: "text", text: "Missing non-empty summary for review verdict." },
            ],
            isError: true,
          };
        }
        const duplicateOf =
          typeof args.duplicateOf === "number" &&
          Number.isInteger(args.duplicateOf) &&
          args.duplicateOf > 0
            ? args.duplicateOf
            : undefined;
        const risk =
          args.risk === "low" || args.risk === "medium" || args.risk === "high"
            ? args.risk
            : undefined;
        const scope =
          args.scope === "small" || args.scope === "medium" || args.scope === "large"
            ? args.scope
            : undefined;
        const goal =
          typeof args.goal === "string" && args.goal.trim()
            ? args.goal.trim()
            : undefined;
        const inScope = Array.isArray(args.inScope)
          ? args.inScope.filter(
              (x): x is string => typeof x === "string" && x.trim().length > 0,
            )
          : undefined;
        const acceptance = Array.isArray(args.acceptance)
          ? args.acceptance.filter(
              (x): x is string => typeof x === "string" && x.trim().length > 0,
            )
          : undefined;

        const res = await deps.submitExternalReviewVerdict(rootSessionId, {
          verdict,
          summary,
          ...(duplicateOf !== undefined ? { duplicateOf } : {}),
          ...(risk ? { risk } : {}),
          ...(scope ? { scope } : {}),
          ...(goal ? { goal } : {}),
          ...(inScope && inScope.length > 0 ? { inScope } : {}),
          ...(acceptance && acceptance.length > 0 ? { acceptance } : {}),
        });
        return {
          content: [
            { type: "text", text: res.message },
            ...(res.data ? [{ type: "json" as const, data: res.data }] : []),
          ],
          ...(res.ok ? {} : { isError: true }),
        };
      }

      if (call.name === GITHUB_OVERLAP_TOOL_DEFINITION.name) {
        const prefixes = parsePathsInput(args.paths);
        if (prefixes.length === 0) {
          return {
            content: [
              {
                type: "text",
                text: "Parameter `paths` cannot be empty; provide at least one file or directory prefix to check.",
              },
            ],
            isError: true,
          };
        }
        const repo = deps.resolveRepo(effectiveCwd);
        const policy = await deps.getEffectivePolicy(repo?.slug);
        const excludeWorktree =
          typeof args.excludeWorktree === "string" && args.excludeWorktree.trim()
            ? args.excludeWorktree.trim()
            : effectiveCwd;

        const report = await deps.engine.checkPathOverlap({
          repo,
          prefixes,
          cwd: effectiveCwd,
          excludeWorktree,
          baseBranch: policy.overlapBaseBranch || undefined,
        });

        if (!report.hasOverlap) {
          return {
            content: [
              {
                type: "text",
                text: `No path overlap detected (checked prefixes: ${report.checkedPrefixes.join(", ")}).`,
              },
              { type: "json", data: report },
            ],
          };
        }

        const lines = [
          `Detected ${report.conflicts.length} in-flight change(s) overlapping target paths:`,
        ];
        for (const c of report.conflicts) {
          lines.push(
            `- **${c.label}**: ${c.files.slice(0, 10).join(", ")}${c.files.length > 10 ? ` (+${c.files.length - 10} more, ${c.files.length} files total)` : ""}`,
          );
        }
        return {
          content: [
            { type: "text", text: lines.join("\n") },
            { type: "json", data: report },
          ],
        };
      }

      if (call.name === GITHUB_CLAIM_TOOL_DEFINITION.name) {
        const action =
          typeof args.action === "string"
            ? args.action.trim().toLowerCase()
            : "";
        const repo = deps.resolveRepo(effectiveCwd);
        if (!repo) {
          return {
            content: [
              {
                type: "text",
                text: "No GitHub remote detected in the current directory and no default repository (owner/repo) is configured.",
              },
            ],
            isError: true,
          };
        }

        const policy = await deps.getEffectivePolicy(repo.slug);
        const rawSessionId =
          typeof ctx?.metadata?.sessionId === "string"
            ? ctx.metadata.sessionId
            : undefined;
        const rootSessionId =
          deps.engine.resolveSessionOwnerId(rawSessionId) ??
          rawSessionId ??
          "cli-session";

        const rawIssueNum =
          args.issueNumber !== undefined ? Number(args.issueNumber) : undefined;
        const issueNumber =
          rawIssueNum !== undefined &&
          Number.isInteger(rawIssueNum) &&
          rawIssueNum > 0
            ? rawIssueNum
            : undefined;

        if (action === "status") {
          if (issueNumber !== undefined) {
            const single = await deps.engine.getClaim(repo, issueNumber, policy, {
              fresh: true,
            });
            if (!single.ok) {
              return {
                content: [
                  {
                    type: "text",
                    text: `Failed to check claim status for #${issueNumber}: ${single.error ?? "unknown error"}`,
                  },
                ],
                isError: true,
              };
            }
            if (!single.claim) {
              return {
                content: [
                  {
                    type: "text",
                    text: `Issue #${issueNumber} is currently unclaimed (policy mode: ${policy.claimMode}).`,
                  },
                  {
                    type: "json",
                    data: {
                      repo: repo.slug,
                      issueNumber,
                      claimMode: policy.claimMode,
                      claimed: false,
                      claim: null,
                    },
                  },
                ],
              };
            }
            const ownedByCurrent = single.claim.sessionId === rootSessionId;
            return {
              content: [
                {
                  type: "text",
                  text: `${formatClaimLine(single.claim)} (${ownedByCurrent ? "held by current session" : "held by another session/device"})`,
                },
                {
                  type: "json",
                  data: {
                    repo: repo.slug,
                    issueNumber,
                    claimMode: policy.claimMode,
                    claimed: true,
                    ownedByCurrentSession: ownedByCurrent,
                    claim: single.claim,
                  },
                },
              ],
            };
          }

          const all = await deps.engine.listClaims(repo, policy, { fresh: true });
          if (!all.ok) {
            return {
              content: [
                {
                  type: "text",
                  text: `Failed to list claims for ${repo.slug}: ${all.error ?? "unknown error"}`,
                },
              ],
              isError: true,
            };
          }
          const list = [...all.claims.values()].sort(
            (a, b) => a.issueNumber - b.issueNumber,
          );
          const summary =
            list.length === 0
              ? `No active claims for ${repo.slug} (policy mode: ${policy.claimMode}).`
              : `${repo.slug} has ${list.length} active claim(s):\n${list.map((c) => `- ${formatClaimLine(c)}`).join("\n")}`;
          return {
            content: [
              { type: "text", text: summary },
              {
                type: "json",
                data: {
                  repo: repo.slug,
                  claimMode: policy.claimMode,
                  claims: list,
                },
              },
            ],
          };
        }

        if (issueNumber === undefined) {
          return {
            content: [
              {
                type: "text",
                text: `Action \`${action}\` requires a valid positive integer \`issueNumber\`.`,
              },
            ],
            isError: true,
          };
        }

        if (action === "acquire") {
          const labels = await deps.getIssueLabels(repo.slug, issueNumber);
          const res = await deps.engine.acquireClaim({
            repo,
            issueNumber,
            sessionId: rootSessionId,
            policy,
            ...(labels ? { issueLabels: labels } : {}),
            ...(typeof args.worktree === "string" && args.worktree.trim()
              ? { worktree: args.worktree.trim() }
              : effectiveCwd
                ? { worktree: effectiveCwd }
                : {}),
            ...(typeof args.branch === "string" && args.branch.trim()
              ? { branch: args.branch.trim() }
              : {}),
            ...(args.paths !== undefined
              ? { paths: parsePathsInput(args.paths) }
              : {}),
            ...(typeof args.allowOverlap === "string" && args.allowOverlap.trim()
              ? { allowOverlap: args.allowOverlap.trim() }
              : {}),
            ...(typeof args.ignoreBlocked === "string" && args.ignoreBlocked.trim()
              ? { ignoreBlocked: args.ignoreBlocked.trim() }
              : {}),
            ...(typeof args.ignoreParent === "string" && args.ignoreParent.trim()
              ? { ignoreParent: args.ignoreParent.trim() }
              : {}),
            ...(args.force === true ? { force: true } : {}),
            ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
          });
          if (res.ok) {
            await deps.onClaimMutated?.(
              repo,
              issueNumber,
              "acquire",
              res.claim,
              rootSessionId,
            );
          }
          return {
            content: [
              { type: "text", text: res.message },
              { type: "json", data: res },
            ],
            ...(res.ok ? {} : { isError: true }),
          };
        }

        if (action === "handover") {
          const res = await deps.engine.handoverClaim({
            repo,
            issueNumber,
            sessionId: rootSessionId,
            policy,
            ...(typeof args.worktree === "string" && args.worktree.trim()
              ? { worktree: args.worktree.trim() }
              : effectiveCwd
                ? { worktree: effectiveCwd }
                : {}),
            ...(typeof args.branch === "string" && args.branch.trim()
              ? { branch: args.branch.trim() }
              : {}),
            ...(args.paths !== undefined
              ? { paths: parsePathsInput(args.paths) }
              : {}),
            ...(args.force === true ? { force: true } : {}),
            ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
          });
          if (res.ok) {
            await deps.onClaimMutated?.(
              repo,
              issueNumber,
              "handover",
              res.claim,
              rootSessionId,
            );
          }
          return {
            content: [
              { type: "text", text: res.message },
              { type: "json", data: res },
            ],
            ...(res.ok ? {} : { isError: true }),
          };
        }

        if (action === "release") {
          const res = await deps.engine.releaseClaim({
            repo,
            issueNumber,
            sessionId: rootSessionId,
            policy,
            ...(args.force === true ? { force: true } : {}),
            ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
          });
          if (res.ok) {
            await deps.onClaimMutated?.(
              repo,
              issueNumber,
              "release",
              undefined,
              rootSessionId,
            );
          }
          return {
            content: [
              { type: "text", text: res.message },
              { type: "json", data: res },
            ],
            ...(res.ok ? {} : { isError: true }),
          };
        }

        return {
          content: [
            {
              type: "text",
              text: `Unknown claim action "${action}"; supported actions: status, acquire, handover, release.`,
            },
          ],
          isError: true,
        };
      }

      return {
        content: [{ type: "text", text: `Unknown tool: ${call.name}` }],
        isError: true,
      };
    },
  };
}
