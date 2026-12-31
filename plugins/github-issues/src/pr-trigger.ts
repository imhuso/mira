import type { FlowOccurrence, FlowTriggerContribution } from "@mira/flow-api";

export const PULL_REQUEST_MERGED_TRIGGER_ID = "pullRequest.merged";
const RECENT_MERGED_PR_PAGE_SIZE = 30;
const RECENT_MERGED_PR_MAX_PAGES = 10;

export interface MergedPullRequestInfo {
  readonly slug: string;
  readonly number: number;
  readonly url: string;
  readonly title?: string;
  readonly branch?: string;
  readonly mergedAt?: string;
  readonly issueNumber?: number;
  readonly cwd?: string;
  readonly at?: number;
}

interface GithubMergedPrApiResponse {
  readonly number: number;
  readonly title?: string | null;
  readonly html_url: string;
  readonly merged?: boolean;
  readonly merged_at?: string | null;
  readonly updated_at?: string | null;
  readonly head?: { readonly ref?: string } | null;
}

export function pullRequestMergedKey(slug: string, prNumber: number): string {
  return `${slug}#${prNumber}`;
}

export function buildPullRequestMergedOccurrence(
  info: MergedPullRequestInfo,
): FlowOccurrence {
  const key = pullRequestMergedKey(info.slug, info.number);
  const parsedMergedAt = info.mergedAt ? Date.parse(info.mergedAt) : NaN;
  const at = Number.isFinite(parsedMergedAt) ? parsedMergedAt : (info.at ?? Date.now());
  const issueId =
    info.issueNumber !== undefined
      ? `github:${info.slug}#${info.issueNumber}`
      : undefined;
  return {
    key,
    at,
    summary: info.title ? `PR #${info.number} ${info.title}` : `PR #${info.number}`,
    data: {
      slug: info.slug,
      number: info.number,
      url: info.url,
      ...(info.title ? { title: info.title } : {}),
      ...(info.branch ? { branch: info.branch } : {}),
      ...(info.mergedAt ? { mergedAt: info.mergedAt } : {}),
      ...(info.issueNumber !== undefined ? { issueNumber: info.issueNumber } : {}),
      ...(issueId ? { issueId } : {}),
      ...(info.cwd ? { cwd: info.cwd } : {}),
    },
    refs: [key, ...(issueId ? [issueId] : [])],
  };
}

interface PrMergedSubscriber {
  readonly cwd?: string;
  readonly number?: number;
  readonly emit: (occurrence: FlowOccurrence) => void;
}

export interface PullRequestMergedHubDeps {
  readonly resolveRepo: (cwd?: string) => {
    readonly owner: string;
    readonly repo: string;
    readonly slug: string;
  } | null;
  readonly getApiBaseUrl: () => string;
  readonly buildHeaders: () => Record<string, string>;
  readonly fetchImpl: typeof fetch;
}

export interface PullRequestMergedHub {
  readonly trigger: FlowTriggerContribution;
  notifyMerged(info: MergedPullRequestInfo): void;
}

export function createPullRequestMergedHub(
  deps: PullRequestMergedHubDeps,
): PullRequestMergedHub {
  const subscribers = new Set<PrMergedSubscriber>();

  const trigger: FlowTriggerContribution = {
    id: PULL_REQUEST_MERGED_TRIGGER_ID,
    title: "Pull request merged",
    description: "Fires when a GitHub pull request is merged.",
    paramsSchema: {
      type: "object",
      properties: {
        number: {
          type: "integer",
          description: "Optional pull request number to match",
        },
      },
    },
    subscribe({ scope, params, emit }) {
      const num =
        typeof params.number === "number" && Number.isInteger(params.number) && params.number > 0
          ? params.number
          : undefined;
      const sub: PrMergedSubscriber = {
        ...(scope.cwd?.trim() ? { cwd: scope.cwd.trim() } : {}),
        ...(num !== undefined ? { number: num } : {}),
        emit,
      };
      subscribers.add(sub);
      return () => {
        subscribers.delete(sub);
      };
    },
    async scan({ scope, params, since, signal }) {
      if (signal.aborted) {
        throw new Error("Pull request scan aborted");
      }
      const repo = deps.resolveRepo(scope.cwd);
      if (!repo) return [];
      const apiBase = deps.getApiBaseUrl().replace(/\/+$/, "");
      const headers = deps.buildHeaders();
      const targetNum =
        typeof params.number === "number" && Number.isInteger(params.number) && params.number > 0
          ? params.number
          : undefined;

      if (targetNum !== undefined) {
        const res = await deps.fetchImpl(
          `${apiBase}/repos/${repo.owner}/${repo.repo}/pulls/${targetNum}`,
          { method: "GET", headers, signal },
        );
        if (!res.ok) {
          throw new Error(`GitHub pull request scan failed (HTTP ${res.status})`);
        }
        const raw = (await res.json()) as GithubMergedPrApiResponse;
        if (!raw?.number || !raw.html_url || !(raw.merged || raw.merged_at)) {
          return [];
        }
        const occ = buildPullRequestMergedOccurrence({
          slug: repo.slug,
          number: raw.number,
          url: raw.html_url,
          ...(raw.title ? { title: raw.title } : {}),
          ...(raw.head?.ref ? { branch: raw.head.ref } : {}),
          ...(raw.merged_at ? { mergedAt: raw.merged_at } : {}),
          ...(scope.cwd ? { cwd: scope.cwd } : {}),
        });
        return since > 0 && occ.at < since ? [] : [occ];
      }

      // Baseline scans (since <= 0) read only one page; incremental scans page until updated_at < since.
      const out: FlowOccurrence[] = [];
      const seenKeys = new Set<string>();
      const maxPages = since > 0 ? RECENT_MERGED_PR_MAX_PAGES : 1;
      for (let page = 1; page <= maxPages; page++) {
        if (signal.aborted) {
          throw new Error("Pull request scan aborted");
        }
        const res = await deps.fetchImpl(
          `${apiBase}/repos/${repo.owner}/${repo.repo}/pulls?state=closed&sort=updated&direction=desc&per_page=${RECENT_MERGED_PR_PAGE_SIZE}&page=${page}`,
          { method: "GET", headers, signal },
        );
        if (!res.ok) {
          throw new Error(`GitHub pull request scan failed (HTTP ${res.status})`);
        }
        const list = (await res.json()) as GithubMergedPrApiResponse[];
        if (!Array.isArray(list)) {
          throw new Error("GitHub pull request scan returned an unexpected response");
        }
        for (const raw of list) {
          if (!raw?.number || !raw.html_url || !(raw.merged || raw.merged_at)) {
            continue;
          }
          const occ = buildPullRequestMergedOccurrence({
            slug: repo.slug,
            number: raw.number,
            url: raw.html_url,
            ...(raw.title ? { title: raw.title } : {}),
            ...(raw.head?.ref ? { branch: raw.head.ref } : {}),
            ...(raw.merged_at ? { mergedAt: raw.merged_at } : {}),
            ...(scope.cwd ? { cwd: scope.cwd } : {}),
          });
          if (since > 0 && occ.at < since) continue;
          if (!seenKeys.has(occ.key)) {
            seenKeys.add(occ.key);
            out.push(occ);
          }
        }
        if (since <= 0 || list.length < RECENT_MERGED_PR_PAGE_SIZE) {
          return out;
        }
        const last = list[list.length - 1];
        const lastUpdatedMs = last?.updated_at ? Date.parse(last.updated_at) : NaN;
        if (Number.isFinite(lastUpdatedMs) && lastUpdatedMs < since) {
          return out;
        }
        if (page === maxPages) {
          throw new Error(
            `GitHub pull request scan exceeded ${maxPages} pages without reaching the previous scan time`,
          );
        }
      }
      return out;
    },
  };

  return {
    trigger,
    notifyMerged(info) {
      if (subscribers.size === 0) return;
      const occurrence = buildPullRequestMergedOccurrence(info);
      for (const sub of subscribers) {
        if (sub.number !== undefined && sub.number !== info.number) continue;
        if (sub.cwd && info.cwd && sub.cwd !== info.cwd) continue;
        sub.emit(occurrence);
      }
    },
  };
}
