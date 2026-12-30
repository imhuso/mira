import type {
  ContentContribution,
  ContentEntityPreview,
  ContentPatternRule,
  ContentResolveContext,
  PluginBadge,
  PluginTone,
  PluginViewBlock,
} from "@mira/ui-api";

export const GITHUB_CONTENT_CONTRIBUTION_ID = "github.content";

export const GITHUB_CONTENT_PATTERNS: readonly ContentPatternRule[] = [
  {
    id: "github.pr.url",
    surfaces: ["link"],
    pattern:
      "^https?:\\/\\/(?:www\\.)?github\\.com\\/([A-Za-z0-9_.-]+)\\/([A-Za-z0-9_.-]+)\\/pull\\/(\\d+)(?:[/?#].*)?$",
    flags: "i",
    order: 50,
    icon: "git-pull-request",
    labelTemplate: "$1/$2#$3",
    sameRepoLabelTemplate: "PR #$3",
    repoMatchGroup: "$1/$2",
    entityKeyTemplate: "pr:$1/$2#$3",
    tooltipTemplate: "GitHub PR · $1/$2#$3",
  },
  {
    id: "github.issue.url",
    surfaces: ["link"],
    pattern:
      "^https?:\\/\\/(?:www\\.)?github\\.com\\/([A-Za-z0-9_.-]+)\\/([A-Za-z0-9_.-]+)\\/issues\\/(\\d+)(?:[/?#].*)?$",
    flags: "i",
    order: 51,
    icon: "circle-dot",
    labelTemplate: "$1/$2#$3",
    sameRepoLabelTemplate: "#$3",
    repoMatchGroup: "$1/$2",
    entityKeyTemplate: "issue:$1/$2#$3",
    tooltipTemplate: "GitHub Issue · $1/$2#$3",
  },
  {
    id: "github.commit.url",
    surfaces: ["link"],
    pattern:
      "^https?:\\/\\/(?:www\\.)?github\\.com\\/([A-Za-z0-9_.-]+)\\/([A-Za-z0-9_.-]+)\\/commit\\/([0-9a-fA-F]{7})[0-9a-fA-F]{0,33}(?:[/?#].*)?$",
    flags: "i",
    order: 52,
    icon: "git-commit",
    labelTemplate: "$1/$2@$3",
    sameRepoLabelTemplate: "$3",
    repoMatchGroup: "$1/$2",
    tooltipTemplate: "GitHub Commit · $1/$2@$3",
  },
  {
    id: "github.release.url",
    surfaces: ["link"],
    pattern:
      "^https?:\\/\\/(?:www\\.)?github\\.com\\/([A-Za-z0-9_.-]+)\\/([A-Za-z0-9_.-]+)\\/releases\\/tag\\/([^/?#]+)(?:[/?#].*)?$",
    flags: "i",
    order: 53,
    icon: "tag",
    labelTemplate: "$1/$2 $3",
    sameRepoLabelTemplate: "$3",
    repoMatchGroup: "$1/$2",
    tooltipTemplate: "GitHub Release · $1/$2 $3",
  },
  {
    id: "github.compare.url",
    surfaces: ["link"],
    pattern:
      "^https?:\\/\\/(?:www\\.)?github\\.com\\/([A-Za-z0-9_.-]+)\\/([A-Za-z0-9_.-]+)\\/compare\\/([^/?#]+)(?:[/?#].*)?$",
    flags: "i",
    order: 54,
    icon: "git-compare",
    labelTemplate: "$1/$2 $3",
    sameRepoLabelTemplate: "$3",
    repoMatchGroup: "$1/$2",
    tooltipTemplate: "GitHub Compare · $1/$2 $3",
  },
  {
    id: "github.repo.url",
    surfaces: ["link"],
    pattern:
      "^https?:\\/\\/(?:www\\.)?github\\.com\\/(?!settings|notifications|orgs|organizations|login|marketplace|sponsors|pulls|issues|explore|topics|trending|search|features|pricing|about|collections)([A-Za-z0-9][A-Za-z0-9_.-]{0,38})\\/([A-Za-z0-9_.-]+)\\/?$",
    flags: "i",
    order: 58,
    icon: "github",
    labelTemplate: "$1/$2",
    tooltipTemplate: "GitHub · $1/$2",
  },
  {
    id: "github.cross-repo.ref",
    surfaces: ["text", "inlineCode"],
    pattern:
      "([A-Za-z0-9][A-Za-z0-9_.-]{0,38})\\/([A-Za-z0-9][A-Za-z0-9_.-]{0,99})#(\\d{1,7})",
    order: 60,
    icon: "github",
    labelTemplate: "$1/$2#$3",
    sameRepoLabelTemplate: "#$3",
    repoMatchGroup: "$1/$2",
    hrefTemplate: "https://github.com/$1/$2/issues/$3",
    entityKeyTemplate: "ref:$1/$2#$3",
    tooltipTemplate: "GitHub · $1/$2#$3",
  },
  {
    id: "github.gh-prefix.ref",
    surfaces: ["text", "inlineCode"],
    pattern: "GH-(\\d{1,7})",
    order: 61,
    icon: "github",
    labelTemplate: "GH-$1",
    hrefTemplate: "https://github.com/$(activeRepo)/issues/$1",
    entityKeyTemplate: "ref:$(activeRepo)#$1",
    tooltipTemplate: "GitHub · $(activeRepo)#$1",
  },
];

export interface SyncedIssueLite {
  readonly number: number;
  readonly title: string;
  readonly state: "open" | "closed";
  readonly url: string;
  readonly labels: readonly string[];
  readonly workStatus?: "open" | "in_progress" | "done";
  readonly pullRequest?: {
    readonly number: number;
    readonly url: string;
    readonly title?: string;
    readonly state: "open" | "draft" | "merged" | "closed";
  };
}

export interface GithubContentContributionDeps {
  readonly pageId: string;
  readonly resolveRepoForCwd: (
    workspaceCwd?: string,
  ) => { readonly owner: string; readonly repo: string; readonly slug: string } | null;
  readonly loadIssues: (repoSlug?: string) => Promise<readonly SyncedIssueLite[]>;
  readonly getApiBaseUrl: () => string;
  readonly buildHeaders: () => Record<string, string>;
  readonly fetchImpl: typeof fetch;
}

interface CachedEntityEntry {
  readonly preview: ContentEntityPreview | null;
  readonly expiresAt: number;
}

const ENTITY_PREVIEW_TTL_MS = 5 * 60_000;
const ENTITY_KEY_RE = /^(issue|pr|ref):([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)#(\d+)$/i;

function parseGithubEntityKey(rawKey: string): {
  readonly kind: "issue" | "pr" | "ref";
  readonly owner: string;
  readonly repo: string;
  readonly slug: string;
  readonly number: number;
} | null {
  const m = ENTITY_KEY_RE.exec(rawKey.trim());
  if (!m?.[1] || !m[2] || !m[3] || !m[4]) return null;
  const num = Number(m[4]);
  if (!Number.isSafeInteger(num) || num <= 0) return null;
  const kind = m[1].toLowerCase() as "issue" | "pr" | "ref";
  return {
    kind,
    owner: m[2],
    repo: m[3],
    slug: `${m[2]}/${m[3]}`,
    number: num,
  };
}

function parseFenceIssuePayload(raw: string): {
  readonly repo?: string;
  readonly number?: number;
  readonly title?: string;
  readonly state?: string;
  readonly labels?: readonly string[];
  readonly body?: string;
  readonly url?: string;
} | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      if (parsed && typeof parsed === "object") {
        return {
          ...(typeof parsed.repo === "string" ? { repo: parsed.repo.trim() } : {}),
          ...(typeof parsed.number === "number"
            ? { number: parsed.number }
            : typeof parsed.number === "string" && /^\d+$/.test(parsed.number)
              ? { number: Number(parsed.number) }
              : {}),
          ...(typeof parsed.title === "string" ? { title: parsed.title.trim() } : {}),
          ...(typeof parsed.state === "string" ? { state: parsed.state.trim() } : {}),
          ...(Array.isArray(parsed.labels)
            ? {
                labels: parsed.labels
                  .filter((l): l is string => typeof l === "string" && l.trim().length > 0)
                  .map((l) => l.trim()),
              }
            : {}),
          ...(typeof parsed.body === "string" ? { body: parsed.body.trim() } : {}),
          ...(typeof parsed.url === "string" ? { url: parsed.url.trim() } : {}),
        };
      }
    } catch {
      return null;
    }
  }

  // Lightweight key: value fallback (e.g. `repo: acme/demo\nnumber: 42\ntitle: ...`)
  const map: Record<string, string> = {};
  for (const line of trimmed.split("\n")) {
    const idx = line.indexOf(":");
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim().toLowerCase();
    const val = line.slice(idx + 1).trim();
    if (key && val) map[key] = val;
  }
  if (Object.keys(map).length === 0) return null;
  const numRaw = map.number?.replace(/^#/, "");
  return {
    ...(map.repo ? { repo: map.repo } : {}),
    ...(numRaw && /^\d+$/.test(numRaw) ? { number: Number(numRaw) } : {}),
    ...(map.title ? { title: map.title } : {}),
    ...(map.state ? { state: map.state } : {}),
    ...(map.labels
      ? {
          labels: map.labels
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean),
        }
      : {}),
    ...(map.url ? { url: map.url } : {}),
  };
}

const MAX_PREVIEW_CACHE_ENTRIES = 500;

export function createGithubContentContribution(
  deps: GithubContentContributionDeps,
): ContentContribution {
  const previewCache = new Map<string, CachedEntityEntry>();
  const setPreviewCache = (key: string, entry: CachedEntityEntry): void => {
    if (previewCache.has(key)) {
      previewCache.delete(key);
    } else if (previewCache.size >= MAX_PREVIEW_CACHE_ENTRIES) {
      const oldest = previewCache.keys().next().value;
      if (oldest !== undefined) previewCache.delete(oldest);
    }
    previewCache.set(key, entry);
  };

  const resolveFromLocalCache = async (
    parsed: NonNullable<ReturnType<typeof parseGithubEntityKey>>,
    ctx: ContentResolveContext,
  ): Promise<ContentEntityPreview | null> => {
    const activeRepo = deps.resolveRepoForCwd(ctx.workspaceCwd);
    const isSameRepo = Boolean(
      activeRepo && activeRepo.slug.toLowerCase() === parsed.slug.toLowerCase(),
    );
    const issues = await deps.loadIssues(parsed.slug);

    if (parsed.kind === "issue" || parsed.kind === "ref") {
      const hit = issues.find((i) => i.number === parsed.number);
      if (hit) {
        const statusTone: PluginTone =
          hit.state === "closed"
            ? "default"
            : hit.workStatus === "in_progress"
              ? "warning"
              : hit.workStatus === "done"
                ? "brand"
                : "success";
        const statusLabel =
          hit.state === "closed"
            ? "Closed"
            : hit.workStatus === "in_progress"
              ? "In Progress"
              : hit.workStatus === "done"
                ? "Done"
                : "Open";
        const badges: PluginBadge[] = hit.labels
          .slice(0, 4)
          .map((label) => ({ label }));
        return {
          title: hit.title,
          subtitle: `${parsed.slug}#${hit.number}`,
          icon: "circle-dot",
          statusLabel,
          statusTone,
          ...(badges.length > 0 ? { badges } : {}),
          url: hit.url,
          ...(isSameRepo
            ? { deepLink: `mira://page/${deps.pageId}?item=${hit.number}` }
            : {}),
        };
      }
    }

    if (parsed.kind === "pr" || parsed.kind === "ref") {
      for (const issue of issues) {
        const pr = issue.pullRequest;
        if (pr && pr.number === parsed.number) {
          const statusTone: PluginTone =
            pr.state === "open"
              ? "success"
              : pr.state === "merged"
                ? "brand"
                : "default";
          const statusLabel =
            pr.state === "merged"
              ? "Merged"
              : pr.state === "draft"
                ? "Draft"
                : pr.state === "closed"
                  ? "Closed"
                  : "Open";
          return {
            title: pr.title ?? `PR #${pr.number}`,
            subtitle: `${parsed.slug}#${pr.number}`,
            icon: pr.state === "merged" ? "git-merge" : "git-pull-request",
            statusLabel,
            statusTone,
            url: pr.url,
          };
        }
      }
    }

    return null;
  };

  const resolveFromRemoteApi = async (
    parsed: NonNullable<ReturnType<typeof parseGithubEntityKey>>,
    isSameRepo: boolean,
  ): Promise<ContentEntityPreview | null> => {
    const cacheKey = `${parsed.kind}:${parsed.slug.toLowerCase()}#${parsed.number}`;
    const now = Date.now();
    const cached = previewCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      return cached.preview;
    }

    const base = deps.getApiBaseUrl().replace(/\/+$/, "");
    const endpoint =
      parsed.kind === "pr"
        ? `${base}/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/pulls/${parsed.number}`
        : `${base}/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/issues/${parsed.number}`;

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 3_200);
    try {
      const resp = await deps.fetchImpl(endpoint, {
        headers: deps.buildHeaders(),
        signal: ctrl.signal,
      });
      if (!resp.ok) {
        setPreviewCache(cacheKey, { preview: null, expiresAt: now + 60_000 });
        return null;
      }
      const data = (await resp.json()) as Record<string, unknown>;
      const title = typeof data.title === "string" ? data.title.trim() : "";
      if (!title) return null;

      const isPullRequest =
        parsed.kind === "pr" ||
        (typeof data.pull_request === "object" && data.pull_request !== null);
      const rawState = typeof data.state === "string" ? data.state : "open";
      const isMerged = Boolean(data.merged) || Boolean(
        isPullRequest &&
          typeof data.pull_request === "object" &&
          data.pull_request !== null &&
          (data.pull_request as Record<string, unknown>).merged_at,
      );
      const isDraft = Boolean(data.draft);

      const statusTone: PluginTone = isMerged
        ? "brand"
        : rawState === "open" && !isDraft
          ? "success"
          : "default";
      const statusLabel = isMerged
        ? "Merged"
        : isDraft
          ? "Draft"
          : rawState === "closed"
            ? "Closed"
            : "Open";
      const icon = isPullRequest
        ? isMerged
          ? "git-merge"
          : "git-pull-request"
        : "circle-dot";
      const htmlUrl =
        typeof data.html_url === "string" && data.html_url.trim()
          ? data.html_url.trim()
          : `https://github.com/${parsed.slug}/${isPullRequest ? "pull" : "issues"}/${parsed.number}`;

      const rawLabels = Array.isArray(data.labels) ? data.labels : [];
      const badges: PluginBadge[] = [];
      for (const lbl of rawLabels) {
        if (typeof lbl === "string" && lbl.trim()) {
          badges.push({ label: lbl.trim() });
        } else if (
          lbl &&
          typeof lbl === "object" &&
          typeof (lbl as Record<string, unknown>).name === "string"
        ) {
          badges.push({ label: String((lbl as Record<string, unknown>).name) });
        }
        if (badges.length >= 4) break;
      }

      const preview: ContentEntityPreview = {
        title,
        subtitle: `${parsed.slug}#${parsed.number}`,
        icon,
        statusLabel,
        statusTone,
        ...(badges.length > 0 ? { badges } : {}),
        url: htmlUrl,
        ...(!isPullRequest && isSameRepo
          ? { deepLink: `mira://page/${deps.pageId}?item=${parsed.number}` }
          : {}),
      };
      setPreviewCache(cacheKey, {
        preview,
        expiresAt: now + ENTITY_PREVIEW_TTL_MS,
      });
      return preview;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  };

  return {
    id: GITHUB_CONTENT_CONTRIBUTION_ID,
    pluginId: "github-issues",
    order: 55,
    patterns: GITHUB_CONTENT_PATTERNS,
    fences: [
      {
        lang: "github-issue",
        title: "GitHub Issue",
        icon: "github",
        order: 55,
        async render(code, ctx): Promise<readonly PluginViewBlock[] | null> {
          const parsed = parseFenceIssuePayload(code);
          if (!parsed) return null;
          const activeRepo = deps.resolveRepoForCwd(ctx.workspaceCwd);
          const repoSlug = parsed.repo || activeRepo?.slug;
          let title = parsed.title ?? "";
          let state = parsed.state ?? "open";
          let labels = parsed.labels ?? [];
          let url = parsed.url;

          if (repoSlug && parsed.number !== undefined && !title) {
            const localIssues = await deps.loadIssues(repoSlug);
            const hit = localIssues.find((i) => i.number === parsed.number);
            if (hit) {
              title = hit.title;
              state = hit.state;
              labels = hit.labels;
              url = hit.url;
            }
          }

          if (!title && parsed.number === undefined) return null;
          const resolvedUrl =
            url ??
            (repoSlug && parsed.number !== undefined
              ? `https://github.com/${repoSlug}/issues/${parsed.number}`
              : undefined);
          const badges: PluginBadge[] = labels
            .slice(0, 5)
            .map((l) => ({ label: l }));

          return [
            {
              type: "list",
              items: [
                {
                  id: String(parsed.number ?? title),
                  ...(parsed.number !== undefined
                    ? { numberBadge: `#${parsed.number}` }
                    : {}),
                  statusIcon: state === "closed" ? "closed" : "open",
                  statusTone: state === "closed" ? "default" : "success",
                  title: title || `Issue #${parsed.number}`,
                  ...(repoSlug ? { subtitle: repoSlug } : {}),
                  ...(parsed.body ? { description: parsed.body } : {}),
                  ...(badges.length > 0 ? { badges } : {}),
                  ...(resolvedUrl ? { url: resolvedUrl } : {}),
                },
              ],
            },
          ];
        },
      },
    ],
    async resolveEntity(entityKey, ctx) {
      const parsed = parseGithubEntityKey(entityKey);
      if (!parsed) return null;
      const local = await resolveFromLocalCache(parsed, ctx);
      if (local) return local;
      const activeRepo = deps.resolveRepoForCwd(ctx.workspaceCwd);
      const isSameRepo = Boolean(
        activeRepo && activeRepo.slug.toLowerCase() === parsed.slug.toLowerCase(),
      );
      return resolveFromRemoteApi(parsed, isSameRepo);
    },
  };
}
