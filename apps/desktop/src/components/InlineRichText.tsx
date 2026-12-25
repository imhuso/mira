import {
  memo,
  useMemo,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import {
  compileContentDescriptors,
  findContentTextTokenSpans,
  getContentRenderRegistryVersion,
  inferRepoSlugFromWorkspacePath,
  renderRegisteredInlineCode,
  renderRegisteredLink,
  subscribeContentRenderRegistry,
  type CompiledContentPatternRule,
  type ContentMatchRuntimeContext,
} from "../lib/content-render-registry.ts";
import {
  parseInlineCodeFileRef,
  prefetchWorkspaceFile,
  requestOpenFile,
  type OpenFileRequest,
} from "../lib/diff-parser.ts";
import {
  getSessionPullRequestLinks,
  getSessionSourceBindings,
} from "../lib/session-links.ts";
import { useContentRenderStore } from "../store/content-render-store.ts";
import { useProjectsStore } from "../store/projects-store.ts";
import { useSessionStore } from "../store/session-store.ts";
import { ensureBuiltinContentRenderers } from "./MarkdownContent.tsx";
import { FileTypeIcon } from "./ui/file-type-icon.tsx";
import { Tooltip } from "./ui/tooltip.tsx";

ensureBuiltinContentRenderers();

const CODE_SEGMENT_RE = /(```[\s\S]*?```|`[^`\n]+`)/g;
const MD_INLINE_LINK_RE = /\[([^\][\n]+)\]\(([^)\s]+)\)/g;
const USER_AT_MENTION_RE = /(?<![A-Za-z0-9_:/])(@[^\s"'`()<>[\]{};,，。；：！？]+)/g;
const BARE_URL_OR_URI_RE =
  /\b(?:(?:https?|mira|mira-dev|session|agent|file):\/\/[^\s<>"'`，。；：！？、）》】]+|mailto:[^\s<>"'`，。；：！？、）》】]+)/gi;
const TERMINAL_FILE_LINE_RE =
  /(?<![A-Za-z0-9_:/.-])((?:\.?\.?\/)?(?:[A-Za-z0-9_@.-]+\/)+[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,8}):(\d+)(?::\d+)?(?![A-Za-z0-9_/.-])/g;

export function trimUrlTrailingPunctuation(raw: string): {
  readonly url: string;
  readonly trailing: string;
} {
  let end = raw.length;
  while (end > 0) {
    const ch = raw[end - 1]!;
    if (/[.,;:!?'"\]}>]/.test(ch)) {
      if (ch === ")") {
        break;
      }
      if (ch === "]") {
        const slice = raw.slice(0, end);
        const opens = (slice.match(/\[/g) ?? []).length;
        const closes = (slice.match(/\]/g) ?? []).length;
        if (closes <= opens) break;
      }
      end -= 1;
      continue;
    }
    if (ch === ")") {
      const slice = raw.slice(0, end);
      const opens = (slice.match(/\(/g) ?? []).length;
      const closes = (slice.match(/\)/g) ?? []).length;
      if (closes > opens) {
        end -= 1;
        continue;
      }
    }
    break;
  }
  return {
    url: raw.slice(0, end),
    trailing: raw.slice(end),
  };
}

interface CandidateInlineSpan {
  readonly start: number;
  readonly end: number;
  readonly priority: number;
  readonly render: (key: string) => ReactNode;
}

function selectNonOverlappingSpans(
  candidates: CandidateInlineSpan[],
): CandidateInlineSpan[] {
  if (candidates.length === 0) return [];
  candidates.sort((a, b) => {
    if (a.start !== b.start) return a.start - b.start;
    if (a.priority !== b.priority) return a.priority - b.priority;
    return b.end - b.start - (a.end - a.start);
  });
  const out: CandidateInlineSpan[] = [];
  let cursor = 0;
  for (const c of candidates) {
    if (c.start < cursor || c.end <= c.start) continue;
    out.push(c);
    cursor = c.end;
  }
  return out;
}

function assembleSegmentNodes(
  segment: string,
  spans: readonly CandidateInlineSpan[],
  keyPrefix: string,
): ReactNode {
  if (spans.length === 0) return segment;
  const nodes: ReactNode[] = [];
  let pos = 0;
  for (let i = 0; i < spans.length; i++) {
    const s = spans[i]!;
    if (s.start > pos) {
      nodes.push(segment.slice(pos, s.start));
    }
    nodes.push(<span key={`${keyPrefix}-${i}`}>{s.render(`${keyPrefix}-${i}`)}</span>);
    pos = s.end;
  }
  if (pos < segment.length) {
    nodes.push(segment.slice(pos));
  }
  return nodes;
}

export function renderInlineSegmentWithRegistry(
  segment: string,
  compiledRules: readonly CompiledContentPatternRule[],
  runtimeCtx: ContentMatchRuntimeContext,
  options: {
    readonly mode: "prose" | "terminal";
    readonly keyPrefix: string;
    readonly onOpenFile?: (req: OpenFileRequest) => void;
  },
): ReactNode {
  if (!segment) return segment;

  if (options.mode === "terminal") {
    if (
      segment.length > 2000 ||
      (!segment.includes("://") &&
        !segment.includes("mailto:") &&
        !segment.includes("/") &&
        !segment.includes("#") &&
        !segment.includes("GH-"))
    ) {
      return segment;
    }
  } else {
    if (
      !segment.includes("://") &&
      !segment.includes("mailto:") &&
      !segment.includes("@") &&
      !segment.includes("#") &&
      !segment.includes("[") &&
      !segment.includes("GH-") &&
      compiledRules.length === 0
    ) {
      return segment;
    }
  }

  const candidates: CandidateInlineSpan[] = [];

  // 1. Explicit Markdown `[label](href)` links (prose mode)
  if (options.mode === "prose" && segment.includes("](")) {
    MD_INLINE_LINK_RE.lastIndex = 0;
    let m = MD_INLINE_LINK_RE.exec(segment);
    while (m !== null) {
      const full = m[0];
      const label = m[1]!;
      const href = m[2]!;
      const start = m.index;
      candidates.push({
        start,
        end: start + full.length,
        priority: 1,
        render: () =>
          renderRegisteredLink({
            href,
            plainTextLabel: label,
            children: label,
            streaming: false,
            compiledRules,
            ...(options.onOpenFile ? { onOpenFile: options.onOpenFile } : {}),
            ...runtimeCtx,
          }) ?? full,
      });
      m = MD_INLINE_LINK_RE.exec(segment);
    }
  }

  // 2. `@file` workspace mentions (prose mode)
  if (options.mode === "prose" && segment.includes("@")) {
    USER_AT_MENTION_RE.lastIndex = 0;
    let m = USER_AT_MENTION_RE.exec(segment);
    while (m !== null) {
      const rawMention = m[1]!;
      const start = m.index;
      const ref = parseInlineCodeFileRef(rawMention);
      if (ref) {
        const rawLabel = rawMention.slice(1);
        const segs = rawLabel.split("/").filter(Boolean);
        const shortLabel =
          segs.length > 2 ? `@${segs[segs.length - 1]}` : rawMention;
        candidates.push({
          start,
          end: start + rawMention.length,
          priority: 2,
          render: () => (
            <Tooltip content={ref.path} side="top">
              <button
                type="button"
                onPointerEnter={() =>
                  prefetchWorkspaceFile(ref.path, runtimeCtx.workspaceCwd)
                }
                onClick={() =>
                  options.onOpenFile
                    ? options.onOpenFile(ref)
                    : requestOpenFile(ref)
                }
                className="mira-file-chip"
              >
                <FileTypeIcon
                  path={ref.path}
                  className="size-[13.5px] translate-y-[1.5px] self-baseline"
                />
                <span>{shortLabel}</span>
              </button>
            </Tooltip>
          ),
        });
      }
      m = USER_AT_MENTION_RE.exec(segment);
    }
  }

  // 3. Bare URLs & internal URIs (`https://`, `mailto:`, `mira://`, `session://`, `agent://`, `file://`)
  if (segment.includes("://") || segment.toLowerCase().includes("mailto:")) {
    BARE_URL_OR_URI_RE.lastIndex = 0;
    let m = BARE_URL_OR_URI_RE.exec(segment);
    while (m !== null) {
      const { url } = trimUrlTrailingPunctuation(m[0]);
      if (url.length > 7) {
        const start = m.index;
        candidates.push({
          start,
          end: start + url.length,
          priority: 3,
          render: () =>
            renderRegisteredLink({
              href: url,
              plainTextLabel: url,
              children: url,
              streaming: false,
              compiledRules,
              ...(options.onOpenFile ? { onOpenFile: options.onOpenFile } : {}),
              ...runtimeCtx,
            }) ?? url,
        });
      }
      m = BARE_URL_OR_URI_RE.exec(segment);
    }
  }

  // 4. Terminal stack-trace / compiler `path/to/file.ts:line` links (terminal mode)
  if (
    options.mode === "terminal" &&
    segment.includes("/") &&
    segment.includes(":")
  ) {
    TERMINAL_FILE_LINE_RE.lastIndex = 0;
    let m = TERMINAL_FILE_LINE_RE.exec(segment);
    while (m !== null) {
      const full = m[0];
      const filePath = m[1];
      const lineNum = Number(m[2]);
      const start = m.index;
      if (filePath && Number.isFinite(lineNum) && lineNum > 0) {
        const target: OpenFileRequest = { path: filePath, startLine: lineNum };
        candidates.push({
          start,
          end: start + full.length,
          priority: 4,
          render: () => (
            <button
              type="button"
              onPointerEnter={() =>
                prefetchWorkspaceFile(filePath, runtimeCtx.workspaceCwd)
              }
              onClick={() =>
                options.onOpenFile
                  ? options.onOpenFile(target)
                  : requestOpenFile(target)
              }
              className="cursor-pointer text-[var(--file-link-fg)] underline decoration-[var(--file-link-fg)]/35 underline-offset-2 transition-colors duration-[120ms] hover:decoration-[var(--file-link-fg)]"
            >
              {full}
            </button>
          ),
        });
      }
      m = TERMINAL_FILE_LINE_RE.exec(segment);
    }
  }

  // 5. Plugin `ui.content` plain-text entity tokens (e.g. `owner/repo#42`, `GH-42`)
  const textTokens = findContentTextTokenSpans(
    segment,
    compiledRules,
    runtimeCtx,
  );
  for (const tok of textTokens) {
    candidates.push({
      start: tok.start,
      end: tok.end,
      priority: 5,
      render: () =>
        renderRegisteredLink({
          href: tok.entityUri,
          plainTextLabel: tok.raw,
          children: tok.raw,
          streaming: false,
          compiledRules,
          ...(options.onOpenFile ? { onOpenFile: options.onOpenFile } : {}),
          ...runtimeCtx,
        }) ?? tok.raw,
    });
  }

  const chosen = selectNonOverlappingSpans(candidates);
  return assembleSegmentNodes(segment, chosen, options.keyPrefix);
}

export function useInlineContentRuntime(explicitCwd?: string): {
  readonly compiledRules: readonly CompiledContentPatternRule[];
  readonly runtimeCtx: ContentMatchRuntimeContext;
  readonly revision: string;
} {
  const descriptors = useContentRenderStore((s) => s.descriptors);
  const registryVer = useSyncExternalStore(
    subscribeContentRenderRegistry,
    getContentRenderRegistryVersion,
    getContentRenderRegistryVersion,
  );
  const activeSessionId = useSessionStore((s) => s.activeSessionId ?? undefined);
  const activeSessionCwd = useSessionStore((s) => {
    const sess = s.activeSessionId ? s.sessionsById[s.activeSessionId] : undefined;
    return sess?.cwd;
  });
  const activeSessionProjectCwd = useSessionStore((s) => {
    const sess = s.activeSessionId ? s.sessionsById[s.activeSessionId] : undefined;
    return sess?.projectCwd;
  });
  const activeBoundRepoSlug = useSessionStore((s) => {
    const sess = s.activeSessionId ? s.sessionsById[s.activeSessionId] : undefined;
    if (!sess) return undefined;
    const boundSrcRepo = getSessionSourceBindings(sess).find((b) => b.repo)?.repo;
    if (boundSrcRepo) return boundSrcRepo;
    return getSessionPullRequestLinks(sess).find((p) => p.repo)?.repo;
  });
  const fallbackProjPath = useProjectsStore(
    (s) => s.projects.find((p) => p.id === s.activeProjectId)?.path,
  );
  const effectiveCwd =
    explicitCwd ??
    (activeSessionCwd && activeSessionCwd !== "." ? activeSessionCwd : undefined) ??
    fallbackProjPath;

  const activeRepoSlug = useMemo(
    () =>
      activeBoundRepoSlug ??
      inferRepoSlugFromWorkspacePath(effectiveCwd ?? activeSessionProjectCwd),
    [activeBoundRepoSlug, activeSessionProjectCwd, effectiveCwd],
  );

  const compiledRules = useMemo(
    () => compileContentDescriptors(descriptors),
    [descriptors],
  );

  const runtimeCtx = useMemo<ContentMatchRuntimeContext>(
    () => ({
      ...(activeRepoSlug ? { activeRepoSlug } : {}),
      ...(effectiveCwd ? { workspaceCwd: effectiveCwd } : {}),
      ...(activeSessionId ? { activeSessionId } : {}),
    }),
    [activeRepoSlug, activeSessionId, effectiveCwd],
  );

  const revision = `${registryVer}:${activeRepoSlug ?? ""}:${descriptors.length}`;
  return { compiledRules, runtimeCtx, revision };
}

export type InlineContentRuntime = ReturnType<typeof useInlineContentRuntime>;

function InlineRichTextResolved({
  text,
  mode,
  runtime,
}: {
  readonly text: string;
  readonly mode: "prose" | "terminal";
  readonly runtime: InlineContentRuntime;
}) {
  const { compiledRules, runtimeCtx, revision } = runtime;

  const rendered = useMemo(() => {
    void revision;
    if (!text) return text;
    if (mode === "terminal") {
      return renderInlineSegmentWithRegistry(text, compiledRules, runtimeCtx, {
        mode: "terminal",
        keyPrefix: "t",
      });
    }

    const parts = text.split(CODE_SEGMENT_RE);
    if (parts.length === 1) {
      return renderInlineSegmentWithRegistry(text, compiledRules, runtimeCtx, {
        mode: "prose",
        keyPrefix: "p0",
      });
    }

    return parts.map((part, idx) => {
      if (!part) return null;
      if (part.startsWith("```") && part.endsWith("```") && part.length >= 6) {
        return (
          <code
            // eslint-disable-next-line react/no-array-index-key
            key={`f-${idx}`}
            className="my-1 block overflow-x-auto rounded-[8px] border border-[var(--border)] bg-[var(--code-bg)] px-2.5 py-1.5 font-mono text-[12px] leading-[18px] text-[var(--fg)] whitespace-pre"
          >
            {part}
          </code>
        );
      }
      if (part.startsWith("`") && part.endsWith("`") && part.length >= 2) {
        const inner = part.slice(1, -1);
        const custom = renderRegisteredInlineCode({
          text: inner,
          children: inner,
          streaming: false,
          compiledRules,
          ...runtimeCtx,
        });
        if (custom !== null) {
          // eslint-disable-next-line react/no-array-index-key
          return <span key={`ic-${idx}`}>{custom}</span>;
        }
        return (
          <code
            // eslint-disable-next-line react/no-array-index-key
            key={`c-${idx}`}
            className="rounded-[5px] bg-[var(--code-inline-bg)] px-[5px] py-[1px] font-mono text-[0.88em] text-[var(--code-inline-fg)]"
          >
            {inner}
          </code>
        );
      }
      return (
        // eslint-disable-next-line react/no-array-index-key
        <span key={`s-${idx}`}>
          {renderInlineSegmentWithRegistry(part, compiledRules, runtimeCtx, {
            mode: "prose",
            keyPrefix: `p${idx}`,
          })}
        </span>
      );
    });
  }, [compiledRules, mode, revision, runtimeCtx, text]);

  return <>{rendered}</>;
}

function InlineRichTextConnected({
  text,
  cwd,
  mode,
}: {
  readonly text: string;
  readonly cwd?: string;
  readonly mode: "prose" | "terminal";
}) {
  const runtime = useInlineContentRuntime(cwd);
  return <InlineRichTextResolved text={text} mode={mode} runtime={runtime} />;
}

/**
 * Renders plain-text surfaces (User Message Bubbles & readable Tool Summaries)
 * with unified `@file` mentions, internal/external links, inline code entities,
 * and plugin-contributed `ui.content` entity chips while leaving fenced code blocks intact.
 *
 * Callers rendering many lines (e.g. bash output) may pass a shared `runtime`
 * from `useInlineContentRuntime(cwd)` so each line adds zero store subscriptions.
 */
export const InlineRichText = memo(function InlineRichText({
  text,
  cwd,
  mode = "prose",
  runtime,
}: {
  readonly text: string;
  readonly cwd?: string;
  readonly mode?: "prose" | "terminal";
  readonly runtime?: InlineContentRuntime;
}) {
  if (runtime) {
    return <InlineRichTextResolved text={text} mode={mode} runtime={runtime} />;
  }
  return <InlineRichTextConnected text={text} cwd={cwd} mode={mode} />;
});
