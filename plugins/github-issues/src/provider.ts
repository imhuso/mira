import { findMatchingBlockingLabel } from "./policy.ts";
import { defaultTranslate, type PluginTranslator } from "./i18n.ts";
import {
  issueId,
  matchesIssueFilter,
  type IssueCloseReason,
  type IssueComment,
  type IssueCreateInput,
  type IssueClaimMirrorInput,
  type IssueClaimSnapshot,
  type IssueClaimWriteInput,
  type IssueClaimWriteResult,
  type IssueDependenciesResult,
  type IssueDetail,
  type IssueFilter,
  type IssueProvider,
  type IssueProviderClaim,
  type IssueProviderScopeInfo,
  type IssueScope,
  type IssueStartCheckInput,
  type IssueStartCheckResult,
  type IssueStatus,
  type IssueSummary,
  type IssueSyncResult,
  type IssueWritePatch,
} from "@mira/issue-api";
import {
  extractBodyDependencyNumbers,
  isNonCompletedGithubCloseReason,
} from "./dependencies.ts";

export const GITHUB_ISSUE_PROVIDER_ID = "github";

export interface GithubProviderIssue {
  readonly number: number;
  readonly title: string;
  readonly body: string;
  readonly state: "open" | "closed";
  readonly stateReason?: string;
  readonly closedAt?: string;
  readonly completedAt?: string;
  readonly completionKey?: string;
  readonly url: string;
  readonly author: string;
  readonly labels: readonly string[];
  readonly assignees?: readonly string[];
  readonly createdAt?: string;
  readonly updatedAt: string;
  readonly commentsCount?: number;
  readonly commentsList?: readonly {
    readonly id: string;
    readonly author: string;
    readonly body: string;
    readonly createdAt: string;
  }[];
  readonly workStatus: string;
  readonly sessionId?: string;
  readonly pullRequest?: {
    readonly number: number;
    readonly url: string;
    readonly state: "open" | "draft" | "merged" | "closed";
    readonly mergedAt?: string;
  };
}

export interface GithubProviderRepo {
  readonly owner: string;
  readonly repo: string;
  readonly slug: string;
}

export interface GithubProviderDeps {
  readonly t?: PluginTranslator;
  resolveRepo(cwd?: string): GithubProviderRepo | null;
  getApiBaseUrl(): string;
  buildHeaders(): Record<string, string>;
  fetchImpl: typeof fetch;
  loadIssues(slug?: string): Promise<readonly GithubProviderIssue[]>;
  getLastSyncAt?(slug?: string): string | undefined;
  syncIssues(cwd?: string): Promise<{ readonly ok: boolean; readonly message: string }>;
  syncIssueDetail(
    issueNumber: number,
    cwd?: string,
  ): Promise<{
    readonly ok: boolean;
    readonly issue?: GithubProviderIssue;
    readonly message: string;
  }>;
  markIssueStatus(
    issueNumber: number,
    status: "done" | "open",
    cwd?: string,
  ): Promise<unknown>;
  patchLocalIssue(
    slug: string | undefined,
    issueNumber: number,
    patch: Record<string, unknown>,
  ): Promise<void>;
  getPolicy(slug: string,
  ): Promise<{
    readonly blockingLabels: readonly string[];
    readonly claimLeaseMinutes?: number;
    readonly claimMode: "local" | "remote" | "off";
  }>;
  loadClaim?(
    scope: IssueScope,
    key: string,
  ): Promise<IssueClaimSnapshot | null | undefined>;
  listClaims?(scope: IssueScope): Promise<readonly IssueProviderClaim[] | undefined>;
  mirrorClaim?(
    scope: IssueScope,
    key: string,
    input: IssueClaimMirrorInput,
  ): Promise<void>;
  writeClaim?(
    scope: IssueScope,
    key: string,
    input: IssueClaimWriteInput,
  ): Promise<IssueClaimWriteResult>;
  precheckStart?(input: {
    readonly repo: GithubProviderRepo;
    readonly issueNumber: number;
    readonly cwd: string;
    readonly input: IssueStartCheckInput;
  }): Promise<IssueStartCheckResult | undefined>;
  /** Refuses issues without the project's required comment; undefined when the issue may start. */
  checkRequiredComment?(input: {
    readonly repo: GithubProviderRepo;
    readonly issueNumber: number;
    readonly cwd: string;
  }): Promise<IssueStartCheckResult | undefined>;
  claimRef?(key: string):
    | { readonly refKey: string; readonly refName: string }
    | undefined;
  claimLeaseMinutes?(action: "work" | "triage"): number | undefined;
  resolveDependencies?(input: {
    readonly repo: GithubProviderRepo;
    readonly issueNumber: number;
    readonly body?: string;
    readonly cwd: string;
    readonly fresh?: boolean;
    readonly signal?: AbortSignal;
  }): Promise<IssueDependenciesResult>;
  watch?(scope: IssueScope, onChange: () => void): () => void;
  onSessionStarted?(input: {
    readonly repo: GithubProviderRepo;
    readonly issueNumber: number;
    readonly sessionId: string;
    readonly cwd: string;
    readonly worktree?: boolean;
    readonly branch?: string;
    readonly mode?: "work" | "triage";
  }): Promise<void>;
}

export function githubIssueKey(slug: string, issueNumber: number): string {
  return `${slug}#${issueNumber}`;
}

export function parseGithubIssueKey(
  key: string,
): { readonly slug: string; readonly issueNumber: number } | undefined {
  const trimmed = key.trim();
  const match = /^(.+)#(\d+)$/.exec(trimmed);
  if (!match) {
    return undefined;
  }
  const slug = match[1]!.trim().replace(/^github:/, "");
  const issueNumber = Number(match[2]);
  if (!slug.includes("/") || !Number.isInteger(issueNumber) || issueNumber <= 0) {
    return undefined;
  }
  return { slug, issueNumber };
}

function issueStatusOf(
  issue: GithubProviderIssue,
  blockingLabels: readonly string[],
): IssueStatus {
  if (issue.workStatus === "done" || issue.state === "closed") {
    return "done";
  }
  if (issue.workStatus === "in_progress") {
    return "in_progress";
  }
  if (issue.workStatus === "review") {
    return "review";
  }
  if (issue.workStatus === "blocked") {
    return "blocked";
  }
  if (findMatchingBlockingLabel(issue.labels, blockingLabels)) {
    return "blocked";
  }
  if (issue.pullRequest && issue.pullRequest.state === "open") {
    return "review";
  }
  return "ready";
}

function closeReasonOf(issue: GithubProviderIssue): IssueCloseReason | undefined {
  if (issue.state === "closed") {
    return isNonCompletedGithubCloseReason(issue.stateReason)
      ? "not_planned"
      : "completed";
  }
  // A merged linked PR counts as completed across all paths.
  if (issue.workStatus === "done") {
    return "completed";
  }
  return undefined;
}

function completionMetaOf(issue: GithubProviderIssue): {
  readonly completedAt?: string;
  readonly closeReason?: IssueCloseReason;
  readonly completionKey?: string;
} {
  const closeReason = closeReasonOf(issue);
  if (!closeReason) {
    return {};
  }
  if (closeReason === "not_planned") {
    return { closeReason };
  }
  // Prefer the transition-captured identity stored with the cached issue so PR merge -> issue close keeps one key.
  if (issue.completedAt && issue.completionKey) {
    return {
      closeReason,
      completedAt: issue.completedAt,
      completionKey: issue.completionKey,
    };
  }
  if (issue.state === "closed") {
    const completedAt = issue.closedAt ?? issue.updatedAt;
    return {
      closeReason,
      completedAt,
      completionKey: issue.closedAt ? `closed:${issue.closedAt}` : `closed:${issue.updatedAt}`,
    };
  }
  if (issue.pullRequest?.state === "merged") {
    const completedAt = issue.pullRequest.mergedAt ?? issue.updatedAt;
    return {
      closeReason,
      completedAt,
      completionKey: `pr:${issue.pullRequest.number}:${issue.pullRequest.mergedAt ?? issue.updatedAt}`,
    };
  }
  return {
    closeReason,
    completedAt: issue.updatedAt,
    completionKey: `done:${issue.updatedAt}`,
  };
}

function blockedByOf(issue: GithubProviderIssue, slug: string): string[] {
  const numbers = extractBodyDependencyNumbers(issue.body);
  return numbers.map((num) =>
    issueId({ providerId: GITHUB_ISSUE_PROVIDER_ID, key: githubIssueKey(slug, num) }),
  );
}

function parentOf(issue: GithubProviderIssue, slug: string): string | undefined {
  const match = /(?:parent\s*:|上级(?:需求)?\s*:?)\s*#(\d+)/i.exec(issue.body);
  if (!match) {
    return undefined;
  }
  const num = Number(match[1]);
  if (!Number.isInteger(num) || num <= 0) {
    return undefined;
  }
  return issueId({ providerId: GITHUB_ISSUE_PROVIDER_ID, key: githubIssueKey(slug, num) });
}

function commentsOf(issue: GithubProviderIssue): IssueComment[] {
  return (issue.commentsList ?? []).map((comment) => ({
    author: comment.author,
    createdAt: comment.createdAt,
    body: comment.body,
  }));
}

function summaryFromIssue(
  issue: GithubProviderIssue,
  slug: string,
  blockingLabels: readonly string[],
): IssueSummary {
  const key = githubIssueKey(slug, issue.number);
  const id = issueId({ providerId: GITHUB_ISSUE_PROVIDER_ID, key });
  const assignee = issue.assignees?.length ? issue.assignees.join(", ") : undefined;
  const blockingLabel = findMatchingBlockingLabel(issue.labels, blockingLabels);
  const commentCount =
    issue.commentsList !== undefined ? issue.commentsList.length : issue.commentsCount;
  const completion = completionMetaOf(issue);
  return {
    id,
    ref: { providerId: GITHUB_ISSUE_PROVIDER_ID, key },
    key,
    providerId: GITHUB_ISSUE_PROVIDER_ID,
    title: issue.title,
    status: issueStatusOf(issue, blockingLabels),
    labels: [...issue.labels],
    ...(assignee ? { assignee } : {}),
    ...(parentOf(issue, slug) ? { parent: parentOf(issue, slug) } : {}),
    blockedBy: blockedByOf(issue, slug),
    ...(blockingLabel ? { blockingLabel } : {}),
    ...(issue.createdAt ? { createdAt: issue.createdAt } : {}),
    updatedAt: issue.updatedAt,
    ...(completion.completedAt ? { completedAt: completion.completedAt } : {}),
    ...(completion.closeReason ? { closeReason: completion.closeReason } : {}),
    ...(completion.completionKey ? { completionKey: completion.completionKey } : {}),
    url: issue.url,
    ...(issue.pullRequest
      ? {
          linkedPr: {
            url: issue.pullRequest.url,
            number: issue.pullRequest.number,
            state: issue.pullRequest.state,
            ...(issue.pullRequest.mergedAt ? { mergedAt: issue.pullRequest.mergedAt } : {}),
          },
        }
      : {}),
    ...(typeof commentCount === "number" ? { commentCount } : {}),
    ...(issue.sessionId ? { sessionId: issue.sessionId } : {}),
  };
}

function detailFromIssue(
  issue: GithubProviderIssue,
  slug: string,
  blockingLabels: readonly string[],
): IssueDetail {
  return {
    ...summaryFromIssue(issue, slug, blockingLabels),
    body: issue.body,
    comments: commentsOf(issue),
  };
}

export function createGithubIssueProvider(deps: GithubProviderDeps): IssueProvider {
  const t = deps.t ?? defaultTranslate;
  const resolveTarget = (
    scope: IssueScope,
    key: string,
  ): { readonly repo: GithubProviderRepo; readonly issueNumber: number } => {
    const parsed = parseGithubIssueKey(key);
    if (parsed) {
      const fromScope = deps.resolveRepo(scope.cwd);
      if (fromScope && fromScope.slug.toLowerCase() === parsed.slug.toLowerCase()) {
        return { repo: fromScope, issueNumber: parsed.issueNumber };
      }
      const [owner, repoName] = parsed.slug.split("/");
      if (owner && repoName) {
        return {
          repo: { owner, repo: repoName, slug: `${owner}/${repoName}` },
          issueNumber: parsed.issueNumber,
        };
      }
    }
    const repo = deps.resolveRepo(scope.cwd);
    const bare = Number(key.trim().replace(/^#/, ""));
    if (repo && Number.isInteger(bare) && bare > 0) {
      return { repo, issueNumber: bare };
    }
    throw new Error(t("provider.invalidKey", { key }));
  };

  const findIssue = async (
    scope: IssueScope,
    key: string,
  ): Promise<{
    readonly repo: GithubProviderRepo;
    readonly issueNumber: number;
    readonly issue: GithubProviderIssue;
    readonly blockingLabels: readonly string[];
  }> => {
    const target = resolveTarget(scope, key);
    const policy = await deps.getPolicy(target.repo.slug);
    let issues = await deps.loadIssues(target.repo.slug);
    let issue = issues.find((item) => item.number === target.issueNumber);
    if (!issue) {
      const synced = await deps.syncIssueDetail(target.issueNumber, scope.cwd);
      if (synced.issue) {
        issue = synced.issue;
      } else {
        issues = await deps.loadIssues(target.repo.slug);
        issue = issues.find((item) => item.number === target.issueNumber);
      }
    }
    if (!issue) {
      throw new Error(t("common.issueNotFound", { number: target.issueNumber }));
    }
    return {
      repo: target.repo,
      issueNumber: target.issueNumber,
      issue,
      blockingLabels: policy.blockingLabels,
    };
  };

  const remoteRequest = async (
    path: string,
    init: { readonly method: string; readonly body?: unknown },
  ): Promise<Response> => {
    const base = deps.getApiBaseUrl().replace(/\/+$/, "");
    const res = await deps.fetchImpl(`${base}${path}`, {
      method: init.method,
      headers: {
        ...deps.buildHeaders(),
        ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    });
    return res;
  };

  return {
    id: GITHUB_ISSUE_PROVIDER_ID,
    label: "GitHub Issues",
    capabilities: {
      create: true,
      edit: true,
      comment: true,
      dependencies: true,
      sync: true,
      claim: "git-ref",
      delivery: "pr",
    },
    settingsTarget: {
      pluginId: "github-issues",
    },
    async detect(project) {
      if (deps.resolveRepo(project.cwd)) {
        return true;
      }
      const raw = project.gitRemote?.trim();
      if (!raw) {
        return false;
      }
      const match = /github\.com[/:]([^/]+)\/([^/.#]+?)(?:\.git)?$/i.exec(raw);
      return Boolean(match?.[1] && match?.[2]);
    },
    scopeInfo(scope): IssueProviderScopeInfo | undefined {
      const repo = deps.resolveRepo(scope.cwd);
      if (!repo) {
        return undefined;
      }
      const lastSyncedAt = deps.getLastSyncAt?.(repo.slug);
      return {
        displayLabel: repo.slug,
        externalUrl: `https://github.com/${repo.slug}/issues`,
        ...(lastSyncedAt ? { lastSyncedAt } : {}),
      };
    },
    async sync(scope, key): Promise<IssueSyncResult> {
      if (key?.trim()) {
        const target = resolveTarget(scope, key);
        const res = await deps.syncIssueDetail(target.issueNumber, scope.cwd);
        return {
          ok: res.ok,
          message: res.message,
          syncedAt: new Date().toISOString(),
        };
      }
      const repo = deps.resolveRepo(scope.cwd);
      const res = await deps.syncIssues(scope.cwd);
      const syncedAt = deps.getLastSyncAt?.(repo?.slug) ?? new Date().toISOString();
      return {
        ok: res.ok,
        message: res.message,
        syncedAt,
      };
    },
    async list(scope, filter?: IssueFilter): Promise<IssueSummary[]> {
      const repo = deps.resolveRepo(scope.cwd);
      if (!repo) {
        return [];
      }
      const policy = await deps.getPolicy(repo.slug);
      let issues = await deps.loadIssues(repo.slug);
      if (issues.length === 0) {
        await deps.syncIssues(scope.cwd).catch(() => undefined);
        issues = await deps.loadIssues(repo.slug);
      }
      const summaries = issues.map((issue) =>
        summaryFromIssue(issue, repo.slug, policy.blockingLabels),
      );
      return summaries.filter((summary) => matchesIssueFilter(summary, filter));
    },
    async get(scope, key): Promise<IssueDetail> {
      const target = resolveTarget(scope, key);
      const policy = await deps.getPolicy(target.repo.slug);
      let issues = await deps.loadIssues(target.repo.slug);
      let issue = issues.find((item) => item.number === target.issueNumber);
      if (!issue || !issue.commentsList) {
        const synced = await deps.syncIssueDetail(target.issueNumber, scope.cwd).catch(
          () => ({ ok: false as const, message: t("common.syncFailed"), issue: undefined }),
        );
        if (synced.issue) {
          issue = synced.issue;
        } else if (!issue) {
          issues = await deps.loadIssues(target.repo.slug);
          issue = issues.find((item) => item.number === target.issueNumber);
        }
      }
      if (!issue) {
        throw new Error(t("common.issueNotFound", { number: target.issueNumber }));
      }
      const detail = detailFromIssue(issue, target.repo.slug, policy.blockingLabels);
      if (deps.resolveDependencies) {
        const resolved = await deps
          .resolveDependencies({
            repo: target.repo,
            issueNumber: target.issueNumber,
            body: issue.body,
            cwd: scope.cwd,
          })
          .catch(() => undefined);
        if (resolved && resolved.dependencies.length > 0) {
          const union = [...new Set([...detail.blockedBy, ...resolved.dependencies.map((d) => d.id)])];
          return { ...detail, blockedBy: union };
        }
      }
      return detail;
    },
    ...(deps.resolveDependencies
      ? {
          async dependencies(scope, key, options): Promise<IssueDependenciesResult> {
            const target = resolveTarget(scope, key);
            const issues = await deps.loadIssues(target.repo.slug);
            let issue = issues.find((item) => item.number === target.issueNumber);
            if (!issue) {
              const synced = await deps
                .syncIssueDetail(target.issueNumber, scope.cwd)
                .catch(() => ({ ok: false as const, message: t("common.syncFailed") }));
              if (synced.ok && synced.issue) {
                issue = synced.issue;
              }
            }
            return deps.resolveDependencies!({
              repo: target.repo,
              issueNumber: target.issueNumber,
              ...(issue ? { body: issue.body } : {}),
              cwd: scope.cwd,
              ...(options?.fresh !== undefined ? { fresh: options.fresh } : {}),
              ...(options?.signal ? { signal: options.signal } : {}),
            });
          },
        }
      : {}),
    ...(deps.watch ? { watch: deps.watch } : {}),
    async create(scope, input: IssueCreateInput): Promise<IssueDetail> {
      const repo = deps.resolveRepo(scope.cwd);
      if (!repo) {
        throw new Error(t("provider.noGithubRepo"));
      }
      const res = await remoteRequest(`/repos/${repo.owner}/${repo.repo}/issues`, {
        method: "POST",
        body: {
          title: input.title,
          body: input.body ?? "",
          ...(input.labels && input.labels.length > 0 ? { labels: input.labels } : {}),
        },
      });
      if (!res.ok) {
        throw new Error(t("provider.createFailed", { status: res.status }));
      }
      const created = (await res.json()) as { readonly number?: number };
      const number = Number(created.number);
      if (!Number.isInteger(number) || number <= 0) {
        throw new Error(t("provider.createNoNumber"));
      }
      if (input.status === "done") {
        await remoteRequest(`/repos/${repo.owner}/${repo.repo}/issues/${number}`, {
          method: "PATCH",
          body: { state: "closed" },
        }).catch(() => undefined);
      }
      const synced = await deps.syncIssueDetail(number, scope.cwd).catch(() => ({
        ok: false as const,
        message: t("common.syncFailed"),
      }));
      const policy = await deps.getPolicy(repo.slug);
      if (synced.ok && synced.issue) {
        return detailFromIssue(synced.issue, repo.slug, policy.blockingLabels);
      }
      const fallback: GithubProviderIssue = {
        number,
        title: input.title,
        body: input.body ?? "",
        state: input.status === "done" ? "closed" : "open",
        url: `https://github.com/${repo.slug}/issues/${number}`,
        author: "unknown",
        labels: [...(input.labels ?? [])],
        updatedAt: new Date().toISOString(),
        workStatus: input.status === "done" ? "done" : "open",
      };
      return detailFromIssue(fallback, repo.slug, policy.blockingLabels);
    },
    async update(scope, key, patch: IssueWritePatch): Promise<IssueDetail> {
      const found = await findIssue(scope, key);
      const { repo, issueNumber, issue, blockingLabels } = found;
      const remoteBody: Record<string, unknown> = {};
      if (patch.title !== undefined) remoteBody.title = patch.title;
      if (patch.body !== undefined) remoteBody.body = patch.body;
      if (patch.labels !== undefined) remoteBody.labels = [...patch.labels];
      if (patch.assignee !== undefined) {
        remoteBody.assignees = patch.assignee ? [patch.assignee] : [];
      }
      if (Object.keys(remoteBody).length > 0) {
        const res = await remoteRequest(`/repos/${repo.owner}/${repo.repo}/issues/${issueNumber}`, {
          method: "PATCH",
          body: remoteBody,
        });
        if (!res.ok) {
          throw new Error(t("provider.updateFailed", { number: issueNumber, status: res.status }));
        }
      }
      let localPatch: Record<string, unknown> = {};
      if (patch.title !== undefined) localPatch.title = patch.title;
      if (patch.body !== undefined) localPatch.body = patch.body;
      if (patch.labels !== undefined) localPatch.labels = [...patch.labels];
      if (patch.assignee !== undefined) {
        localPatch.assignees = patch.assignee ? [patch.assignee] : undefined;
      }
      if (patch.status !== undefined) {
        if (patch.status === "done") {
          await deps.markIssueStatus(issueNumber, "done", scope.cwd);
          localPatch = { ...localPatch, workStatus: "done" };
        } else if (patch.status === "ready" || patch.status === "blocked") {
          if (issue.workStatus === "done" || issue.state === "closed") {
            await deps.markIssueStatus(issueNumber, "open", scope.cwd);
            localPatch = { ...localPatch, state: "open" };
          }
          localPatch = {
            ...localPatch,
            workStatus: patch.status === "blocked" ? "blocked" : "open",
          };
        } else {
          localPatch = { ...localPatch, workStatus: patch.status };
        }
      }
      if (Object.keys(localPatch).length > 0) {
        await deps.patchLocalIssue(repo.slug, issueNumber, localPatch).catch(() => undefined);
      }
      const synced = await deps.syncIssueDetail(issueNumber, scope.cwd).catch(() => ({
        ok: false as const,
        message: t("common.syncFailed"),
      }));
      if (synced.ok && synced.issue) {
        return detailFromIssue(synced.issue, repo.slug, blockingLabels);
      }
      return detailFromIssue(
        { ...issue, ...(localPatch as Partial<GithubProviderIssue>) },
        repo.slug,
        blockingLabels,
      );
    },
    async comment(scope, key, body): Promise<void> {
      const target = resolveTarget(scope, key);
      const res = await remoteRequest(
        `/repos/${target.repo.owner}/${target.repo.repo}/issues/${target.issueNumber}/comments`,
        { method: "POST", body: { body } },
      );
      if (!res.ok) {
        throw new Error(t("provider.commentFailed", { number: target.issueNumber, status: res.status }));
      }
      const created = (await res.json().catch(() => ({}))) as {
        readonly id?: number | string;
        readonly created_at?: string;
        readonly user?: { readonly login?: string };
      };
      const issues = await deps.loadIssues(target.repo.slug);
      const existing = issues.find((item) => item.number === target.issueNumber);
      if (existing) {
        const nextComments = [
          ...(existing.commentsList ?? []),
          {
            id: String(created.id ?? `${existing.commentsList?.length ?? 0}`),
            author: created.user?.login ?? "unknown",
            body,
            createdAt: created.created_at ?? new Date().toISOString(),
          },
        ];
        await deps
          .patchLocalIssue(target.repo.slug, target.issueNumber, {
            commentsList: nextComments,
          })
          .catch(() => undefined);
      }
    },
    async checkStart(
      scope,
      key,
      input: IssueStartCheckInput,
    ): Promise<IssueStartCheckResult> {
      const target = resolveTarget(scope, key);
      const policy = await deps.getPolicy(target.repo.slug);
      const checkRequiredComment = async (): Promise<IssueStartCheckResult | undefined> => {
        if (input.action !== "start" || !deps.checkRequiredComment) return undefined;
        try {
          return await deps.checkRequiredComment({
            repo: target.repo,
            issueNumber: target.issueNumber,
            cwd: scope.cwd,
          });
        } catch {
          return {
            ok: false,
            code: "not_ready",
            message: t("provider.requiredCommentFailed", { number: target.issueNumber }),
          };
        }
      };
      if (policy.claimMode === "off") {
        if (input.action === "claim") {
          return {
            ok: false,
            code: "claims_disabled",
            message: t("provider.claimsDisabled"),
          };
        }
        if (input.action === "start" || input.action === "triage") {
          return (await checkRequiredComment()) ?? { ok: true, claimsDisabled: true };
        }
      }
      let issues = await deps.loadIssues(target.repo.slug);
      let issue = issues.find((item) => item.number === target.issueNumber);
      if (!issue) {
        const synced = await deps
          .syncIssueDetail(target.issueNumber, scope.cwd)
          .catch(() => ({ ok: false as const, message: t("common.syncFailed") }));
        if (synced.ok && synced.issue) {
          issue = synced.issue;
        } else {
          issues = await deps.loadIssues(target.repo.slug);
          issue = issues.find((item) => item.number === target.issueNumber);
        }
      }
      if (deps.precheckStart) {
        const prechecked = await deps
          .precheckStart({
            repo: target.repo,
            issueNumber: target.issueNumber,
            cwd: scope.cwd,
            input,
          })
          .catch(() => undefined);
        if (prechecked && !prechecked.ok) {
          return prechecked;
        }
      }
      if (!issue) {
        return (await checkRequiredComment()) ?? { ok: true };
      }
      const status = issueStatusOf(issue, policy.blockingLabels);
      if (status === "done" && input.action !== "triage") {
        return {
          ok: false,
          code: "issue_done",
          message: t("provider.issueDone", { number: issue.number }),
        };
      }
      if (status === "blocked" && input.action !== "triage") {
        return {
          ok: false,
          code: "blocking_label",
          message: t("provider.blockingLabel", {
            number: issue.number,
            labels: issue.labels.join(t("common.listSeparator")),
          }),
        };
      }
      // Last, so that only issues that could otherwise start are sent for preparation.
      return (await checkRequiredComment()) ?? { ok: true };
    },
    async onSessionStarted(scope, key, input): Promise<void> {
      if (!deps.onSessionStarted) {
        return;
      }
      const target = resolveTarget(scope, key);
      await deps.onSessionStarted({
        repo: target.repo,
        issueNumber: target.issueNumber,
        sessionId: input.sessionId,
        cwd: input.cwd,
        ...(input.worktree !== undefined ? { worktree: input.worktree } : {}),
        ...(input.branch ? { branch: input.branch } : {}),
        ...(input.mode ? { mode: input.mode } : {}),
      });
    },
    claimLeaseMinutes(action) {
      const configured = deps.claimLeaseMinutes?.(action);
      if (typeof configured === "number" && configured > 0) {
        return configured;
      }
      return action === "triage" ? 30 : undefined;
    },
    async claimMechanism(scope, key) {
      const target = resolveTarget(scope, key);
      const policy = await deps.getPolicy(target.repo.slug);
      return policy.claimMode === "remote"
        ? "git-ref"
        : policy.claimMode === "off"
          ? "none"
          : "local";
    },
    ...(deps.claimRef ? { claimRef: deps.claimRef } : {}),
    ...(deps.loadClaim ? { loadClaim: deps.loadClaim } : {}),
    ...(deps.listClaims ? { listClaims: deps.listClaims } : {}),
    ...(deps.mirrorClaim ? { mirrorClaim: deps.mirrorClaim } : {}),
    ...(deps.writeClaim ? { writeClaim: deps.writeClaim } : {}),
  };
}
