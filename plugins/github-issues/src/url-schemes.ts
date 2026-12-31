import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type {
  ToolContext,
  ToolResult,
  VirtualUrlSchemeHandler,
} from "@mira/tool-api";

const execFileAsync = promisify(execFile);

export interface GithubUrlSchemeDeps {
  readonly resolveRepoForCwd: (
    workspaceCwd?: string,
  ) => { readonly owner: string; readonly repo: string; readonly slug: string } | null;
  readonly getApiBaseUrl: () => string;
  readonly buildHeaders: () => Record<string, string>;
  readonly fetchImpl: typeof fetch;
}

function isValidGithubSegment(segment: string): boolean {
  if (
    !segment ||
    segment === "." ||
    segment === ".." ||
    segment.startsWith("-")
  ) {
    return false;
  }
  return /^[A-Za-z0-9_.-]+$/.test(segment);
}

function parseRepoAndNumber(
  rest: string,
  resolveRepoForCwd: GithubUrlSchemeDeps["resolveRepoForCwd"],
  cwd?: string,
): {
  readonly owner: string;
  readonly repo: string;
  readonly number: number;
  readonly subPath: string;
} | null {
  const cleaned = rest.replace(/^\/+/, "").replace(/\/+$/, "").trim();
  // Match `owner/repo/123[/subPath]` or `123[/subPath]`
  const explicitMatch =
    /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/(\d+)(?:\/(.*))?$/.exec(cleaned);
  if (explicitMatch) {
    const owner = explicitMatch[1]!;
    const repo = explicitMatch[2]!;
    if (!isValidGithubSegment(owner) || !isValidGithubSegment(repo)) {
      return null;
    }
    const num = Number.parseInt(explicitMatch[3]!, 10);
    if (!Number.isSafeInteger(num) || num <= 0) return null;
    return {
      owner,
      repo,
      number: num,
      subPath: (explicitMatch[4] ?? "").trim().toLowerCase(),
    };
  }

  const shortMatch = /^#?(\d+)(?:\/(.*))?$/.exec(cleaned);
  if (shortMatch) {
    const num = Number.parseInt(shortMatch[1]!, 10);
    if (!Number.isSafeInteger(num) || num <= 0) return null;
    const repoInfo = resolveRepoForCwd(cwd);
    if (!repoInfo) return null;
    return {
      owner: repoInfo.owner,
      repo: repoInfo.repo,
      number: num,
      subPath: (shortMatch[2] ?? "").trim().toLowerCase(),
    };
  }

  return null;
}

async function fetchJsonOrGhFallback<T>(params: {
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly fetchImpl: typeof fetch;
  readonly ghArgs: readonly string[];
  readonly cwd?: string;
  readonly signal?: AbortSignal;
}): Promise<T> {
  const res = await params.fetchImpl(params.url, {
    method: "GET",
    headers: params.headers,
    ...(params.signal ? { signal: params.signal } : {}),
  });
  if (res.ok) {
    return (await res.json()) as T;
  }
  // Fallback to `gh api` when local `gh` CLI holds auth credentials
  if (res.status === 401 || res.status === 403 || res.status === 404) {
    try {
      const { stdout } = await execFileAsync("gh", [...params.ghArgs], {
        cwd: params.cwd ?? process.cwd(),
        encoding: "utf8",
        maxBuffer: 8 * 1024 * 1024,
        signal: params.signal,
      });
      return JSON.parse(stdout) as T;
    } catch {
      // Fall through to HTTP status error below
    }
  }
  throw new Error(`GitHub API HTTP ${res.status} ${res.statusText}`);
}

export function createGithubUrlSchemeHandlers(
  deps: GithubUrlSchemeDeps,
): readonly VirtualUrlSchemeHandler[] {
  const issueScheme: VirtualUrlSchemeHandler = {
    scheme: "issue",
    description:
      "Read GitHub Issue details & comments (`issue://<number>` or `issue://<owner>/<repo>/<number>`)",
    async read(url: string, ctx?: ToolContext): Promise<ToolResult> {
      const rest = url.replace(/^issue:\/\//i, "");
      const target = parseRepoAndNumber(rest, deps.resolveRepoForCwd, ctx?.cwd);
      if (!target) {
        return {
          content: [
            {
              type: "text",
              text: `Invalid or unresolved issue:// target "${url}". Usage: issue://<number> (in a GitHub repo) or issue://<owner>/<repo>/<number>.`,
            },
          ],
          isError: true,
        };
      }

      const apiBase = deps.getApiBaseUrl().replace(/\/+$/, "");
      const headers = deps.buildHeaders();
      const slug = `${target.owner}/${target.repo}`;

      try {
        const issue = await fetchJsonOrGhFallback<{
          readonly number: number;
          readonly title: string;
          readonly state: string;
          readonly html_url?: string;
          readonly body?: string | null;
          readonly user?: { readonly login?: string };
          readonly labels?: ReadonlyArray<string | { readonly name?: string }>;
          readonly comments?: number;
        }>({
          url: `${apiBase}/repos/${slug}/issues/${target.number}`,
          headers,
          fetchImpl: deps.fetchImpl,
          ghArgs: ["api", `repos/${slug}/issues/${target.number}`],
          ...(ctx?.cwd ? { cwd: ctx.cwd } : {}),
          ...(ctx?.signal ? { signal: ctx.signal } : {}),
        });

        const labels = (issue.labels ?? [])
          .map((l) => (typeof l === "string" ? l : (l.name ?? "")))
          .filter(Boolean);

        const lines: string[] = [
          `# Issue ${slug}#${issue.number}: ${issue.title}`,
          `- State: ${issue.state} · Author: ${issue.user?.login ?? "-"} · Labels: ${labels.join(", ") || "(none)"}`,
          ...(issue.html_url ? [`- URL: ${issue.html_url}`] : []),
          "",
          issue.body?.trim() || "(empty body)",
        ];

        if ((issue.comments ?? 0) > 0 || target.subPath === "comments") {
          try {
            const comments = await fetchJsonOrGhFallback<
              ReadonlyArray<{
                readonly user?: { readonly login?: string };
                readonly created_at?: string;
                readonly body?: string | null;
              }>
            >({
              url: `${apiBase}/repos/${slug}/issues/${target.number}/comments?per_page=30`,
              headers,
              fetchImpl: deps.fetchImpl,
              ghArgs: [
                "api",
                `repos/${slug}/issues/${target.number}/comments?per_page=30`,
              ],
              ...(ctx?.cwd ? { cwd: ctx.cwd } : {}),
              ...(ctx?.signal ? { signal: ctx.signal } : {}),
            });
            if (comments.length > 0) {
              lines.push("", `## Comments (${comments.length})`);
              for (const c of comments) {
                lines.push(
                  `\n### @${c.user?.login ?? "unknown"} (${c.created_at ?? ""})\n${(c.body ?? "").trim()}`,
                );
              }
            }
          } catch {
            // Best-effort comments attachment
          }
        }

        return {
          content: [{ type: "text", text: lines.join("\n") }],
        };
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: `Failed to read ${url}: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          isError: true,
        };
      }
    },
  };

  const prScheme: VirtualUrlSchemeHandler = {
    scheme: "pr",
    description:
      "Read GitHub Pull Request metadata, changed files, diff, or review comments (`pr://<number>[/files|/diff|/comments]`)",
    async read(url: string, ctx?: ToolContext): Promise<ToolResult> {
      const rest = url.replace(/^pr:\/\//i, "");
      const target = parseRepoAndNumber(rest, deps.resolveRepoForCwd, ctx?.cwd);
      if (!target) {
        return {
          content: [
            {
              type: "text",
              text: `Invalid or unresolved pr:// target "${url}". Usage: pr://<number>[/files|/diff|/comments] or pr://<owner>/<repo>/<number>.`,
            },
          ],
          isError: true,
        };
      }

      const apiBase = deps.getApiBaseUrl().replace(/\/+$/, "");
      const headers = deps.buildHeaders();
      const slug = `${target.owner}/${target.repo}`;

      try {
        if (target.subPath === "diff") {
          const diffHeaders = {
            ...headers,
            Accept: "application/vnd.github.v3.diff",
          };
          const res = await deps.fetchImpl(
            `${apiBase}/repos/${slug}/pulls/${target.number}`,
            {
              method: "GET",
              headers: diffHeaders,
              ...(ctx?.signal ? { signal: ctx.signal } : {}),
            },
          );
          let diffText = "";
          if (res.ok) {
            diffText = await res.text();
          } else {
            const { stdout } = await execFileAsync(
              "gh",
              ["pr", "diff", String(target.number), "-R", slug],
              {
                cwd: ctx?.cwd ?? process.cwd(),
                encoding: "utf8",
                maxBuffer: 8 * 1024 * 1024,
                signal: ctx?.signal,
              },
            );
            diffText = stdout;
          }
          const truncated = diffText.length > 60_000;
          return {
            content: [
              {
                type: "text",
                text: `[pr://${slug}/${target.number}/diff]\n${truncated ? `${diffText.slice(0, 60_000)}\n... truncated (${diffText.length} chars)` : diffText}`,
              },
            ],
          };
        }

        const pr = await fetchJsonOrGhFallback<{
          readonly number: number;
          readonly title: string;
          readonly state: string;
          readonly draft?: boolean;
          readonly merged?: boolean;
          readonly html_url?: string;
          readonly body?: string | null;
          readonly user?: { readonly login?: string };
          readonly head?: { readonly ref?: string; readonly sha?: string };
          readonly base?: { readonly ref?: string };
          readonly additions?: number;
          readonly deletions?: number;
          readonly changed_files?: number;
        }>({
          url: `${apiBase}/repos/${slug}/pulls/${target.number}`,
          headers,
          fetchImpl: deps.fetchImpl,
          ghArgs: ["api", `repos/${slug}/pulls/${target.number}`],
          ...(ctx?.cwd ? { cwd: ctx.cwd } : {}),
          ...(ctx?.signal ? { signal: ctx.signal } : {}),
        });

        const files = await fetchJsonOrGhFallback<
          ReadonlyArray<{
            readonly filename: string;
            readonly status: string;
            readonly additions: number;
            readonly deletions: number;
          }>
        >({
          url: `${apiBase}/repos/${slug}/pulls/${target.number}/files?per_page=100`,
          headers,
          fetchImpl: deps.fetchImpl,
          ghArgs: [
            "api",
            `repos/${slug}/pulls/${target.number}/files?per_page=100`,
          ],
          ...(ctx?.cwd ? { cwd: ctx.cwd } : {}),
          ...(ctx?.signal ? { signal: ctx.signal } : {}),
        }).catch(() => []);

        const stateLabel = pr.merged
          ? "merged"
          : pr.draft
            ? "draft"
            : pr.state;

        const out: string[] = [
          `# PR ${slug}#${pr.number}: ${pr.title}`,
          `- State: ${stateLabel} · Author: ${pr.user?.login ?? "-"} · Branch: ${pr.head?.ref ?? "?"} -> ${pr.base?.ref ?? "?"}`,
          `- Stats: +${pr.additions ?? 0} -${pr.deletions ?? 0} across ${pr.changed_files ?? files.length} file(s)`,
          ...(pr.html_url ? [`- URL: ${pr.html_url}`] : []),
        ];

        if (target.subPath !== "files") {
          out.push("", pr.body?.trim() || "(empty description)");
        }

        if (files.length > 0) {
          out.push("", `## Changed Files (${files.length})`);
          for (const f of files) {
            out.push(`- [${f.status}] ${f.filename} (+${f.additions} -${f.deletions})`);
          }
        }

        if (target.subPath === "comments") {
          const reviewComments = await fetchJsonOrGhFallback<
            ReadonlyArray<{
              readonly user?: { readonly login?: string };
              readonly path?: string;
              readonly line?: number | null;
              readonly body?: string | null;
            }>
          >({
            url: `${apiBase}/repos/${slug}/pulls/${target.number}/comments?per_page=50`,
            headers,
            fetchImpl: deps.fetchImpl,
            ghArgs: [
              "api",
              `repos/${slug}/pulls/${target.number}/comments?per_page=50`,
            ],
            ...(ctx?.cwd ? { cwd: ctx.cwd } : {}),
            ...(ctx?.signal ? { signal: ctx.signal } : {}),
          }).catch(() => []);

          if (reviewComments.length > 0) {
            out.push("", `## Review Comments (${reviewComments.length})`);
            for (const rc of reviewComments) {
              const loc = rc.path
                ? ` on \`${rc.path}${rc.line ? `:${rc.line}` : ""}\``
                : "";
              out.push(
                `- **@${rc.user?.login ?? "reviewer"}**${loc}: ${(rc.body ?? "").trim()}`,
              );
            }
          }
        } else {
          out.push(
            "",
            `_Tip: Read \`pr://${pr.number}/diff\` for unified diff or \`pr://${pr.number}/comments\` for inline review comments._`,
          );
        }

        return {
          content: [{ type: "text", text: out.join("\n") }],
        };
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: `Failed to read ${url}: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          isError: true,
        };
      }
    },
  };

  return [issueScheme, prScheme];
}
