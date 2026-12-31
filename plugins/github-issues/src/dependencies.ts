import {
  issueId,
  type IssueCloseReason,
  type IssueDependenciesResult,
  type IssueDependency,
  type IssueDependencyState,
  type IssueLinkedPrState,
} from "@mira/issue-api";

export const GITHUB_PROVIDER_ID = "github";
const DEPENDENCY_PAGE_SIZE = 50;
const DEPENDENCY_MAX_PAGES = 20;
const BODY_DEP_PATTERN = /(?:blocked\s+by|depends\s+on|依赖|阻塞于)\s*[:：]?\s*#(\d+)/gi;

export interface GithubRepoRef {
  readonly owner: string;
  readonly repo: string;
  readonly slug: string;
}

export interface GithubDependencyCachedIssue {
  readonly number: number;
  readonly title?: string;
  readonly body?: string;
  readonly state?: "open" | "closed";
  readonly stateReason?: string;
  readonly closeReason?: IssueCloseReason;
  readonly workStatus?: string;
  readonly pullRequest?: {
    readonly number: number;
    readonly state: IssueLinkedPrState;
    readonly mergedAt?: string;
  };
}

export interface ResolvedGithubDependency extends IssueDependency {
  readonly number: number;
  readonly repoSlug: string;
}

export interface ResolveGithubDependenciesResult extends IssueDependenciesResult {
  readonly dependencies: readonly ResolvedGithubDependency[];
  /** True when the remote GraphQL query for native blockedBy failed or was truncated. */
  readonly nativeUnknown: boolean;
}

export interface ResolveGithubDependenciesInput {
  readonly repo: GithubRepoRef;
  readonly issueNumber: number;
  /** Issue body text; used when non-fresh or when GraphQL omits the body. */
  readonly body?: string;
  readonly cachedIssues?: readonly GithubDependencyCachedIssue[];
  readonly getApiBaseUrl: () => string;
  readonly buildHeaders: () => Record<string, string>;
  readonly fetchImpl: typeof fetch;
  /** Optional fresh PR state lookup for an open dependency issue in the same repo. */
  readonly resolveLinkedPrState?: (
    issueNumber: number,
    cached: GithubDependencyCachedIssue | undefined,
  ) => Promise<IssueLinkedPrState | undefined>;
  readonly fresh?: boolean;
  readonly signal?: AbortSignal;
}

interface GraphqlIssueNode {
  readonly number?: number;
  readonly title?: string;
  readonly state?: string;
  readonly stateReason?: string | null;
  readonly closedAt?: string | null;
  readonly repository?: {
    readonly nameWithOwner?: string | null;
  } | null;
}

interface GraphqlBlockedByResponse {
  readonly data?: {
    readonly repository?: {
      readonly issue?: {
        readonly body?: string | null;
        readonly blockedBy?: {
          readonly pageInfo?: {
            readonly hasNextPage?: boolean;
            readonly endCursor?: string | null;
          };
          readonly nodes?: ReadonlyArray<GraphqlIssueNode | null>;
        };
      } | null;
      readonly [alias: string]: unknown;
    } | null;
  };
  readonly errors?: ReadonlyArray<{ readonly message?: string }>;
}

export function extractBodyDependencyNumbers(body: string): number[] {
  const out: number[] = [];
  const pattern = new RegExp(BODY_DEP_PATTERN.source, BODY_DEP_PATTERN.flags);
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(body)) !== null) {
    const num = Number(match[1]);
    if (Number.isInteger(num) && num > 0 && !out.includes(num)) {
      out.push(num);
    }
  }
  return out;
}

export function isNonCompletedGithubCloseReason(raw: string | null | undefined): boolean {
  const normalized = String(raw ?? "").trim().toLowerCase();
  return normalized === "not_planned" || normalized === "duplicate";
}

function githubDepKey(slug: string, num: number): string {
  return `${slug}#${num}`;
}

function githubDepId(slug: string, num: number): string {
  return issueId({ providerId: GITHUB_PROVIDER_ID, key: githubDepKey(slug, num) });
}

function entryKey(slug: string, num: number): string {
  return `${slug.toLowerCase()}#${num}`;
}

function stateFromGraphqlNode(
  node: GraphqlIssueNode,
  linkedPrState?: IssueLinkedPrState,
): IssueDependencyState {
  const rawState = String(node.state ?? "").toUpperCase();
  const reason = String(node.stateReason ?? "").toUpperCase();
  if (rawState === "CLOSED") {
    return isNonCompletedGithubCloseReason(reason) ? "not_planned" : "completed";
  }
  if (rawState === "OPEN") {
    // A merged PR counts as completed unless the issue was explicitly reopened afterward.
    if (linkedPrState === "merged" && reason !== "REOPENED") {
      return "completed";
    }
    return "open";
  }
  return "unknown";
}

function stateFromCachedIssue(
  cached: GithubDependencyCachedIssue | undefined,
  linkedPrState?: IssueLinkedPrState,
): IssueDependencyState {
  if (!cached) return "unknown";
  if (cached.state === "closed") {
    const reason = cached.closeReason ?? cached.stateReason ?? "";
    return isNonCompletedGithubCloseReason(reason) ? "not_planned" : "completed";
  }
  if (cached.state === "open") {
    const reason = (cached.stateReason ?? "").toUpperCase();
    if ((linkedPrState === "merged" || cached.workStatus === "done") && reason !== "REOPENED") {
      return "completed";
    }
    return "open";
  }
  return "unknown";
}

async function runGraphql(
  input: Pick<ResolveGithubDependenciesInput, "getApiBaseUrl" | "buildHeaders" | "fetchImpl" | "signal">,
  query: string,
  variables: Record<string, unknown>,
): Promise<{ readonly ok: true; readonly payload: GraphqlBlockedByResponse } | { readonly ok: false; readonly message: string }> {
  const apiBase = input.getApiBaseUrl().replace(/\/+$/, "");
  try {
    const res = await input.fetchImpl(`${apiBase}/graphql`, {
      method: "POST",
      headers: {
        ...input.buildHeaders(),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ query, variables }),
      ...(input.signal ? { signal: input.signal } : {}),
    });
    if (!res.ok) {
      return { ok: false, message: `GitHub GraphQL failed (HTTP ${res.status})` };
    }
    const payload = (await res.json()) as GraphqlBlockedByResponse;
    return { ok: true, payload };
  } catch (err) {
    return {
      ok: false,
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Single authoritative resolver for GitHub issue dependencies.
 * Combines body references (`Depends on #N`, `Blocked by #N`, `依赖 #N`, `阻塞于 #N`)
 * with paginated native GitHub `blockedBy` links (preserving cross-repo identities),
 * returning each dependency's state and explicitly distinguishing "none" from "could not determine".
 */
export async function resolveGithubDependencies(
  input: ResolveGithubDependenciesInput,
): Promise<ResolveGithubDependenciesResult> {
  const cachedByNumber = new Map<number, GithubDependencyCachedIssue>(
    (input.cachedIssues ?? []).map((item) => [item.number, item]),
  );
  const targetCached = cachedByNumber.get(input.issueNumber);

  const bodyNumbersSet = new Set<number>();
  if (input.body !== undefined) {
    for (const num of extractBodyDependencyNumbers(input.body)) {
      bodyNumbersSet.add(num);
    }
  } else if (targetCached?.body !== undefined) {
    for (const num of extractBodyDependencyNumbers(targetCached.body)) {
      bodyNumbersSet.add(num);
    }
  }

  const nativeEntries = new Map<
    string,
    { readonly repoSlug: string; readonly number: number; readonly node: GraphqlIssueNode }
  >();
  let nativeOk = true;
  let nativeUnknown = false;
  let failureMessage: string | undefined;
  let gotFreshBody = false;

  const firstPageQuery = `query($owner: String!, $repo: String!, $number: Int!, $after: String) {
    repository(owner: $owner, name: $repo) {
      issue(number: $number) {
        body
        blockedBy(first: ${DEPENDENCY_PAGE_SIZE}, after: $after) {
          pageInfo {
            hasNextPage
            endCursor
          }
          nodes {
            number
            title
            state
            stateReason
            closedAt
            repository {
              nameWithOwner
            }
          }
        }
      }
    }
  }`;

  let cursor: string | null = null;
  let pages = 0;
  while (pages < DEPENDENCY_MAX_PAGES) {
    pages += 1;
    const result = await runGraphql(input, firstPageQuery, {
      owner: input.repo.owner,
      repo: input.repo.repo,
      number: input.issueNumber,
      after: cursor,
    });
    if (!result.ok) {
      nativeOk = false;
      nativeUnknown = true;
      failureMessage = result.message;
      break;
    }
    const { payload } = result;
    const issueNode = payload.data?.repository?.issue;
    if (!issueNode) {
      nativeOk = false;
      nativeUnknown = true;
      failureMessage =
        payload.errors?.[0]?.message ??
        `Could not load dependencies for #${input.issueNumber}`;
      break;
    }
    if (pages === 1 && typeof issueNode.body === "string") {
      // Fresh lookups trust the authoritative body returned by GraphQL over any cached body.
      if (input.fresh) {
        bodyNumbersSet.clear();
        gotFreshBody = true;
      }
      if (input.fresh || input.body === undefined) {
        for (const num of extractBodyDependencyNumbers(issueNode.body)) {
          bodyNumbersSet.add(num);
        }
      }
    }
    const nodes = issueNode.blockedBy?.nodes ?? [];
    for (const node of nodes) {
      if (node && typeof node.number === "number" && Number.isInteger(node.number) && node.number > 0) {
        const repoSlug = node.repository?.nameWithOwner?.trim() || input.repo.slug;
        nativeEntries.set(entryKey(repoSlug, node.number), {
          repoSlug,
          number: node.number,
          node,
        });
      }
    }
    if (payload.errors && payload.errors.length > 0 && nodes.length === 0) {
      nativeOk = false;
      nativeUnknown = true;
      failureMessage = payload.errors[0]?.message ?? failureMessage;
      break;
    }
    const pageInfo = issueNode.blockedBy?.pageInfo;
    if (pageInfo?.hasNextPage) {
      const nextCursor = typeof pageInfo.endCursor === "string" ? pageInfo.endCursor : "";
      if (!nextCursor || nextCursor === cursor) {
        nativeOk = false;
        nativeUnknown = true;
        failureMessage = `Incomplete blockedBy pagination for #${input.issueNumber}`;
        break;
      }
      cursor = nextCursor;
    } else {
      break;
    }
    if (pages >= DEPENDENCY_MAX_PAGES) {
      nativeOk = false;
      nativeUnknown = true;
      failureMessage = `Too many blockedBy pages for #${input.issueNumber} (limit ${DEPENDENCY_MAX_PAGES})`;
    }
  }

  // If fresh requested GraphQL body and native query failed, we still keep any cached body refs.
  if (input.fresh && !gotFreshBody && input.body !== undefined && bodyNumbersSet.size === 0) {
    for (const num of extractBodyDependencyNumbers(input.body)) {
      bodyNumbersSet.add(num);
    }
  }

  // Body references always belong to input.repo.slug; match only same-repo native entries.
  const sameRepoSlugLower = input.repo.slug.toLowerCase();
  const bodyOnlyNumbers = [...bodyNumbersSet].filter(
    (num) => !nativeEntries.has(entryKey(input.repo.slug, num)),
  );
  const bodyNodes = new Map<number, GraphqlIssueNode>();
  let bodyLookupFailed = false;
  if (bodyOnlyNumbers.length > 0 && nativeOk) {
    const CHUNK = 30;
    for (let i = 0; i < bodyOnlyNumbers.length; i += CHUNK) {
      const chunk = bodyOnlyNumbers.slice(i, i + CHUNK);
      const selections = chunk
        .map(
          (num) =>
            `dep_${num}: issue(number: ${num}) { number title state stateReason closedAt }`,
        )
        .join("\n        ");
      const batchQuery = `query($owner: String!, $repo: String!) {
        repository(owner: $owner, name: $repo) {
          ${selections}
        }
      }`;
      const batchRes = await runGraphql(input, batchQuery, {
        owner: input.repo.owner,
        repo: input.repo.repo,
      });
      if (!batchRes.ok) {
        bodyLookupFailed = true;
        failureMessage = failureMessage ?? batchRes.message;
        break;
      }
      const repoData = batchRes.payload.data?.repository;
      if (!repoData) {
        bodyLookupFailed = true;
        failureMessage =
          failureMessage ??
          batchRes.payload.errors?.[0]?.message ??
          "Could not load body dependency states";
        break;
      }
      for (const num of chunk) {
        const node = repoData[`dep_${num}`] as GraphqlIssueNode | null | undefined;
        if (node && typeof node.number === "number") {
          bodyNodes.set(num, node);
        }
      }
    }
  }

  const combined = new Map<
    string,
    { readonly repoSlug: string; readonly number: number; readonly inNative: boolean; readonly inBody: boolean; readonly node?: GraphqlIssueNode }
  >();
  for (const [key, entry] of nativeEntries) {
    combined.set(key, {
      repoSlug: entry.repoSlug,
      number: entry.number,
      inNative: true,
      inBody:
        entry.repoSlug.toLowerCase() === sameRepoSlugLower &&
        bodyNumbersSet.has(entry.number),
      node: entry.node,
    });
  }
  for (const num of bodyNumbersSet) {
    const key = entryKey(input.repo.slug, num);
    if (combined.has(key)) continue;
    const node = bodyNodes.get(num);
    combined.set(key, {
      repoSlug: input.repo.slug,
      number: num,
      inNative: false,
      inBody: true,
      ...(node ? { node } : {}),
    });
  }

  const ordered = [...combined.values()].sort((a, b) => {
    const cmp = a.repoSlug.toLowerCase().localeCompare(b.repoSlug.toLowerCase());
    return cmp !== 0 ? cmp : a.number - b.number;
  });

  let anyDepUnknown = false;
  const dependencies: ResolvedGithubDependency[] = [];

  for (const item of ordered) {
    const isSameRepo = item.repoSlug.toLowerCase() === sameRepoSlugLower;
    const source: "body" | "native" | "both" =
      item.inNative && item.inBody ? "both" : item.inNative ? "native" : "body";
    const cached = isSameRepo ? cachedByNumber.get(item.number) : undefined;

    let linkedPrState = input.fresh ? undefined : cached?.pullRequest?.state;
    const rawState = String(item.node?.state ?? (input.fresh ? "" : cached?.state) ?? "").toUpperCase();
    if (
      isSameRepo &&
      input.resolveLinkedPrState &&
      (rawState === "OPEN" || (!item.node && (!cached || input.fresh)))
    ) {
      try {
        const resolved = await input.resolveLinkedPrState(item.number, cached);
        if (resolved !== undefined) {
          linkedPrState = resolved;
        }
      } catch {
        // Leave state undefined/cached as-is.
      }
    }

    let state: IssueDependencyState;
    if (item.node) {
      state = stateFromGraphqlNode(item.node, linkedPrState);
    } else if (nativeOk && !bodyLookupFailed) {
      state = "unknown";
      anyDepUnknown = true;
    } else if (cached && !input.fresh) {
      state = stateFromCachedIssue(cached, linkedPrState);
      if (state === "unknown") anyDepUnknown = true;
    } else {
      state = "unknown";
      anyDepUnknown = true;
    }

    const title = item.node?.title ?? cached?.title;
    dependencies.push({
      repoSlug: item.repoSlug,
      number: item.number,
      id: githubDepId(item.repoSlug, item.number),
      key: githubDepKey(item.repoSlug, item.number),
      ...(title ? { title } : {}),
      state,
      ...(linkedPrState ? { linkedPrState } : {}),
      source,
    });
  }

  const unknown = nativeUnknown || bodyLookupFailed || anyDepUnknown;
  return {
    ok: !unknown,
    ...(unknown ? { unknown: true } : {}),
    nativeUnknown,
    dependencies,
    ...(failureMessage ? { message: failureMessage } : {}),
  };
}
