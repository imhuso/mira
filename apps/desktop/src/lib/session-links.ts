import type {
  PluginViewDocument,
  SessionPullRequestLink,
  SessionPullRequestState,
  SessionSourceBinding,
} from "@mira/ui-api";
import { inferRepoSlugFromWorkspacePath } from "./content-render-registry.ts";

export interface SessionWithMetadata {
  readonly metadata?: Readonly<Record<string, unknown>>;
}

function isPrState(val: unknown): val is SessionPullRequestState {
  return val === "open" || val === "draft" || val === "merged" || val === "closed";
}

function isWorkStatus(val: unknown): val is "open" | "in_progress" | "done" {
  return val === "open" || val === "in_progress" || val === "done";
}

/** Normalizes legacy `#owner/repo#2349` labels into concise `#2349`. */
export function normalizeIssueBindingLabel(label: string): string {
  const match = /^#[^#\s]+\/[^#\s]+#(\d+)$/.exec(label.trim());
  return match ? `#${match[1]}` : label;
}

function parseSingleSourceBinding(raw: unknown): SessionSourceBinding | null {
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;
  if (
    typeof rec.pluginId !== "string" ||
    typeof rec.pageId !== "string" ||
    typeof rec.itemId !== "string" ||
    typeof rec.kind !== "string" ||
    typeof rec.label !== "string"
  ) {
    return null;
  }
  return {
    pluginId: rec.pluginId,
    pageId: rec.pageId,
    itemId: rec.itemId,
    kind: rec.kind,
    label: normalizeIssueBindingLabel(rec.label),
    ...(typeof rec.repo === "string" ? { repo: rec.repo } : {}),
    ...(typeof rec.number === "number" ? { number: rec.number } : {}),
    ...(typeof rec.title === "string" ? { title: rec.title } : {}),
    ...(typeof rec.url === "string" ? { url: rec.url } : {}),
    ...(isWorkStatus(rec.workStatus) ? { workStatus: rec.workStatus } : {}),
    ...(rec.mode === "work" || rec.mode === "triage"
      ? { mode: rec.mode }
      : {}),
  };
}

function parseGithubIssueRef(
  source: SessionSourceBinding,
): { readonly repo: string; readonly number: number } | null {
  if (
    typeof source.repo === "string" &&
    source.repo.trim() &&
    typeof source.number === "number" &&
    Number.isInteger(source.number) &&
    source.number > 0
  ) {
    return { repo: source.repo.trim(), number: source.number };
  }
  for (const raw of [source.itemId, source.url]) {
    if (typeof raw !== "string" || !raw.trim()) continue;
    const fromUrl = /github\.com\/([^/\s]+)\/([^/\s#]+)\/issues\/(\d+)/i.exec(
      raw,
    );
    if (fromUrl) {
      return {
        repo: `${fromUrl[1]}/${fromUrl[2]}`,
        number: Number(fromUrl[3]),
      };
    }
    const fromId = /^(?:github:)?([^#\s]+\/[^#\s]+)#(\d+)$/.exec(raw.trim());
    if (fromId) {
      const number = Number(fromId[2]);
      if (Number.isInteger(number) && number > 0) {
        return { repo: fromId[1]!, number };
      }
    }
  }
  return null;
}

function synthesizeTopLevelGithubBindings(
  metadata: Readonly<Record<string, unknown>>,
): readonly SessionSourceBinding[] {
  const providerId =
    typeof metadata.issueProviderId === "string" ? metadata.issueProviderId : undefined;
  const rawIds = Array.isArray(metadata.issueIds)
    ? metadata.issueIds
    : typeof metadata.issueId === "string"
      ? [metadata.issueId]
      : [];
  const rawKeys = Array.isArray(metadata.issueKeys)
    ? metadata.issueKeys
    : typeof metadata.issueKey === "string"
      ? [metadata.issueKey]
      : [];
  const candidates = [...rawIds, ...rawKeys].filter(
    (item): item is string => typeof item === "string" && item.trim().length > 0,
  );
  const refs: Array<{ readonly repo: string; readonly number: number }> = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    const trimmed = candidate.trim();
    const explicitGithub = trimmed.startsWith("github:");
    if (!explicitGithub && providerId !== "github") continue;
    const match = /^(?:github:)?([^#\s]+\/[^#\s]+)#(\d+)$/.exec(trimmed);
    if (!match) continue;
    const number = Number(match[2]);
    if (!Number.isInteger(number) || number <= 0) continue;
    const key = `${match[1]}#${number}`;
    if (seen.has(key)) continue;
    seen.add(key);
    refs.push({ repo: match[1]!, number });
  }
  const title =
    typeof metadata.issueTitle === "string" && metadata.issueTitle.trim()
      ? metadata.issueTitle.trim()
      : undefined;
  const mode =
    metadata.mode === "work" || metadata.mode === "triage"
      ? metadata.mode
      : undefined;
  return refs.map(({ repo, number }) => {
    const issueKey = `${repo}#${number}`;
    return {
      pluginId: "issue-board",
      pageId: "issue.board",
      itemId: `github:${issueKey}`,
      kind: "issue",
      repo,
      number,
      label: `#${number}`,
      ...(title ? { title } : {}),
      url: `https://github.com/${repo}/issues/${number}`,
      ...(mode ? { mode } : {}),
    };
  });
}

function parseSinglePullRequestLink(raw: unknown): SessionPullRequestLink | null {
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;
  if (
    typeof rec.number !== "number" ||
    !Number.isInteger(rec.number) ||
    rec.number <= 0 ||
    typeof rec.url !== "string" ||
    !rec.url.trim()
  ) {
    return null;
  }
  const issueNumbers = Array.isArray(rec.issueNumbers)
    ? rec.issueNumbers
        .map((n) => Number(n))
        .filter((n) => Number.isInteger(n) && n > 0)
    : [];
  return {
    number: rec.number,
    url: rec.url.trim(),
    state: isPrState(rec.state) ? rec.state : "open",
    ...(typeof rec.title === "string" && rec.title.trim()
      ? { title: rec.title.trim() }
      : {}),
    ...(typeof rec.repo === "string" && rec.repo.trim()
      ? { repo: rec.repo.trim() }
      : {}),
    ...(typeof rec.branch === "string" && rec.branch.trim()
      ? { branch: rec.branch.trim() }
      : {}),
    ...(issueNumbers.length > 0 ? { issueNumbers } : {}),
    ...(typeof rec.updatedAt === "number" ? { updatedAt: rec.updatedAt } : {}),
  };
}

export function getSessionSourceBindings(
  session?: SessionWithMetadata | null,
): readonly SessionSourceBinding[] {
  const rawList = session?.metadata?.sources;
  const out: SessionSourceBinding[] = [];
  const seen = new Set<string>();
  if (Array.isArray(rawList)) {
    for (const entry of rawList) {
      const parsed = parseSingleSourceBinding(entry);
      if (!parsed) continue;
      const key = `${parsed.pageId}:${parsed.itemId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(parsed);
    }
  }
  if (out.length > 0) return out;
  const fallback = parseSingleSourceBinding(session?.metadata?.source);
  if (fallback) return [fallback];
  const meta = session?.metadata;
  return meta ? synthesizeTopLevelGithubBindings(meta) : [];
}

export function getSessionSourceBinding(
  session?: SessionWithMetadata | null,
): SessionSourceBinding | null {
  return getSessionSourceBindings(session)[0] ?? null;
}

export function getSessionPullRequestLinks(
  session?: SessionWithMetadata | null,
): readonly SessionPullRequestLink[] {
  const rawList = session?.metadata?.pullRequests;
  const out: SessionPullRequestLink[] = [];
  const seen = new Set<string>();
  if (Array.isArray(rawList)) {
    for (const entry of rawList) {
      const parsed = parseSinglePullRequestLink(entry);
      if (!parsed) continue;
      if (seen.has(parsed.url)) continue;
      seen.add(parsed.url);
      out.push(parsed);
    }
  }
  if (out.length > 0) return out;
  const fallback = parseSinglePullRequestLink(session?.metadata?.pullRequest);
  return fallback ? [fallback] : [];
}

export function getSessionPullRequestLink(
  session?: SessionWithMetadata | null,
): SessionPullRequestLink | null {
  return getSessionPullRequestLinks(session)[0] ?? null;
}

export interface ModifierKeyEventLike {
  readonly metaKey?: boolean;
  readonly ctrlKey?: boolean;
}

export function isExternalOpenModifierEvent(
  event?: ModifierKeyEventLike | null,
): boolean {
  return Boolean(event && (event.metaKey || event.ctrlKey));
}

export function extractMenuSelectModifierEvent(
  event: Event,
): ModifierKeyEventLike | null {
  const detail = (
    event as CustomEvent<{ readonly originalEvent?: ModifierKeyEventLike }>
  ).detail;
  if (detail?.originalEvent) return detail.originalEvent;
  return event as unknown as ModifierKeyEventLike;
}

export function isGithubIssueSourceBinding(
  source?: SessionSourceBinding | null,
): boolean {
  if (!source) return false;
  if (source.kind === "github-issue" || source.pluginId === "github-issues") {
    return true;
  }
  const isIssueBoardSource =
    source.kind === "issue" ||
    source.pluginId === "issue-board" ||
    source.pageId === "issue.board";
  return isIssueBoardSource && parseGithubIssueRef(source) !== null;
}

export function resolveSessionSourceFilterHint(
  source?: SessionSourceBinding | null,
): "in_progress" | "done" | undefined {
  if (!isGithubIssueSourceBinding(source)) return undefined;
  return source?.workStatus === "in_progress" || source?.workStatus === "done"
    ? source.workStatus
    : undefined;
}

export function resolveSessionSourceExternalUrl(
  source?: SessionSourceBinding | null,
): string | null {
  if (!source) return null;
  if (typeof source.url === "string" && source.url.trim()) {
    return source.url.trim();
  }
  if (
    source.kind === "github-issue" ||
    isGithubIssueSourceBinding(source)
  ) {
    const ref = parseGithubIssueRef(source);
    if (ref) {
      return `https://github.com/${ref.repo}/issues/${ref.number}`;
    }
  }
  return null;
}

export function resolveProjectPluginPageExternalUrl(options: {
  readonly pageId: string;
  readonly document?: Pick<PluginViewDocument, "externalUrl"> | null;
  readonly boundSources?: readonly SessionSourceBinding[];
  readonly boundPrs?: readonly SessionPullRequestLink[];
  readonly workspaceCwd?: string;
}): string | null {
  const docUrl = options.document?.externalUrl?.trim();
  if (docUrl) return docUrl;
  if (options.pageId === "github.issues") {
    const repoSlug =
      options.boundSources?.find((b) => b.repo?.trim())?.repo?.trim() ??
      options.boundPrs?.find((p) => p.repo?.trim())?.repo?.trim() ??
      inferRepoSlugFromWorkspacePath(options.workspaceCwd);
    if (repoSlug) {
      return `https://github.com/${repoSlug}/issues`;
    }
  }
  return null;
}
