import type {
  ContentContributionDescriptor,
  ContentPatternRule,
  PluginTone,
} from "@mira/ui-api";
import type { ReactNode } from "react";
import type { OpenFileRequest } from "./diff-parser.ts";

export const MIRA_ENTITY_SCHEME = "mira-entity://";

export interface ContentMatchRuntimeContext {
  readonly activeRepoSlug?: string;
  readonly workspaceCwd?: string;
  readonly activeSessionId?: string;
}

export interface CompiledContentPatternRule {
  readonly pluginId: string;
  readonly descriptorOrder: number;
  readonly hasEntityResolver: boolean;
  readonly rule: ContentPatternRule;
  readonly effectiveOrder: number;
  readonly singleRegex: RegExp;
  readonly globalRegex: RegExp;
}

export interface ResolvedPluginEntityMatch {
  readonly pluginId: string;
  readonly ruleId: string;
  readonly icon: string;
  readonly tone?: PluginTone;
  readonly presentation: "chip" | "inline";
  readonly primaryLabel: string;
  readonly customProseLabel?: string;
  readonly secondaryBadge?: string;
  readonly href?: string;
  readonly deepLink?: string;
  readonly entityKey?: string;
  readonly hasEntityResolver: boolean;
  readonly fallbackTooltip?: string;
  readonly isSameRepo: boolean;
}

export interface LinkRenderContext extends ContentMatchRuntimeContext {
  readonly href: string;
  readonly plainTextLabel?: string;
  readonly children: ReactNode;
  readonly streaming: boolean;
  readonly onOpenFile?: (req: OpenFileRequest) => void;
  readonly compiledRules: readonly CompiledContentPatternRule[];
}

export interface InlineCodeRenderContext extends ContentMatchRuntimeContext {
  readonly text: string;
  readonly children: ReactNode;
  readonly streaming: boolean;
  readonly onOpenFile?: (req: OpenFileRequest) => void;
  readonly compiledRules: readonly CompiledContentPatternRule[];
}

export interface FenceRenderContext extends ContentMatchRuntimeContext {
  readonly lang: string;
  readonly rawInfo?: string;
  readonly filePath?: string;
  readonly code: string;
  readonly streaming: boolean;
  readonly onOpenFile?: (req: OpenFileRequest) => void;
}

export interface LinkRendererEntry {
  readonly id: string;
  readonly order: number;
  render(ctx: LinkRenderContext): ReactNode | null;
}

export interface InlineCodeRendererEntry {
  readonly id: string;
  readonly order: number;
  render(ctx: InlineCodeRenderContext): ReactNode | null;
}

export interface FenceRendererEntry {
  readonly id: string;
  readonly order: number;
  render(ctx: FenceRenderContext): ReactNode | null;
}

export interface TextTokenSpan {
  readonly start: number;
  readonly end: number;
  readonly raw: string;
  readonly entityUri: string;
}

export interface TextTokenizerEntry {
  readonly id: string;
  readonly order: number;
  tokenize(
    text: string,
    ctx: ContentMatchRuntimeContext,
  ): readonly TextTokenSpan[];
}

type RegistryListener = () => void;

const linkRenderers = new Map<string, LinkRendererEntry>();
const inlineCodeRenderers = new Map<string, InlineCodeRendererEntry>();
const fenceRenderers = new Map<string, FenceRendererEntry>();
const textTokenizers = new Map<string, TextTokenizerEntry>();
let sortedLinkRenderers: readonly LinkRendererEntry[] = [];
let sortedInlineCodeRenderers: readonly InlineCodeRendererEntry[] = [];
let sortedFenceRenderers: readonly FenceRendererEntry[] = [];
let sortedTextTokenizers: readonly TextTokenizerEntry[] = [];
const listeners = new Set<RegistryListener>();
let registryVersion = 0;

function rebuildSortedLinkRenderers(): void {
  sortedLinkRenderers = [...linkRenderers.values()].sort(
    (a, b) => a.order - b.order,
  );
}

function rebuildSortedInlineCodeRenderers(): void {
  sortedInlineCodeRenderers = [...inlineCodeRenderers.values()].sort(
    (a, b) => a.order - b.order,
  );
}

function rebuildSortedFenceRenderers(): void {
  sortedFenceRenderers = [...fenceRenderers.values()].sort(
    (a, b) => a.order - b.order,
  );
}

function rebuildSortedTextTokenizers(): void {
  sortedTextTokenizers = [...textTokenizers.values()].sort(
    (a, b) => a.order - b.order,
  );
}

function notifyRegistryChanged(): void {
  registryVersion += 1;
  for (const fn of listeners) {
    try {
      fn();
    } catch {
      // Isolate subscriber errors
    }
  }
}

export function subscribeContentRenderRegistry(
  listener: RegistryListener,
): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getContentRenderRegistryVersion(): number {
  return registryVersion;
}

export function registerLinkRenderer(entry: LinkRendererEntry): () => void {
  linkRenderers.set(entry.id, entry);
  rebuildSortedLinkRenderers();
  notifyRegistryChanged();
  return () => {
    if (linkRenderers.get(entry.id) === entry) {
      linkRenderers.delete(entry.id);
      rebuildSortedLinkRenderers();
      notifyRegistryChanged();
    }
  };
}

export function registerInlineCodeRenderer(
  entry: InlineCodeRendererEntry,
): () => void {
  inlineCodeRenderers.set(entry.id, entry);
  rebuildSortedInlineCodeRenderers();
  notifyRegistryChanged();
  return () => {
    if (inlineCodeRenderers.get(entry.id) === entry) {
      inlineCodeRenderers.delete(entry.id);
      rebuildSortedInlineCodeRenderers();
      notifyRegistryChanged();
    }
  };
}

export function registerFenceRenderer(entry: FenceRendererEntry): () => void {
  fenceRenderers.set(entry.id, entry);
  rebuildSortedFenceRenderers();
  notifyRegistryChanged();
  return () => {
    if (fenceRenderers.get(entry.id) === entry) {
      fenceRenderers.delete(entry.id);
      rebuildSortedFenceRenderers();
      notifyRegistryChanged();
    }
  };
}

export function registerTextTokenizer(entry: TextTokenizerEntry): () => void {
  textTokenizers.set(entry.id, entry);
  rebuildSortedTextTokenizers();
  notifyRegistryChanged();
  return () => {
    if (textTokenizers.get(entry.id) === entry) {
      textTokenizers.delete(entry.id);
      rebuildSortedTextTokenizers();
      notifyRegistryChanged();
    }
  };
}

export function renderRegisteredLink(ctx: LinkRenderContext): ReactNode | null {
  for (const entry of sortedLinkRenderers) {
    const out = entry.render(ctx);
    if (out !== null && out !== undefined) {
      return out;
    }
  }
  return null;
}

export function renderRegisteredInlineCode(
  ctx: InlineCodeRenderContext,
): ReactNode | null {
  for (const entry of sortedInlineCodeRenderers) {
    const out = entry.render(ctx);
    if (out !== null && out !== undefined) {
      return out;
    }
  }
  return null;
}

export function renderRegisteredFence(ctx: FenceRenderContext): ReactNode | null {
  for (const entry of sortedFenceRenderers) {
    const out = entry.render(ctx);
    if (out !== null && out !== undefined) {
      return out;
    }
  }
  return null;
}

function sanitizeFlags(rawFlags: string | undefined, withGlobal: boolean): string {
  const allowed = new Set(["i", "m", "s", "u"]);
  let out = "";
  for (const ch of rawFlags ?? "") {
    if (allowed.has(ch) && !out.includes(ch)) {
      out += ch;
    }
  }
  if (withGlobal && !out.includes("g")) {
    out += "g";
  }
  return out;
}

const compiledDescriptorsCache = new WeakMap<
  readonly ContentContributionDescriptor[],
  readonly CompiledContentPatternRule[]
>();

export function compileContentDescriptors(
  descriptors: readonly ContentContributionDescriptor[],
): readonly CompiledContentPatternRule[] {
  const cached = compiledDescriptorsCache.get(descriptors);
  if (cached) {
    return cached;
  }
  const out: CompiledContentPatternRule[] = [];
  for (const desc of descriptors) {
    for (const rule of desc.patterns) {
      if (!rule.pattern || !Array.isArray(rule.surfaces) || rule.surfaces.length === 0) {
        continue;
      }
      try {
        const singleRegex = new RegExp(
          rule.pattern,
          sanitizeFlags(rule.flags, false),
        );
        const globalRegex = new RegExp(
          rule.pattern,
          sanitizeFlags(rule.flags, true),
        );
        out.push({
          pluginId: desc.pluginId,
          descriptorOrder: desc.order ?? 100,
          hasEntityResolver: desc.hasEntityResolver,
          rule,
          effectiveOrder: rule.order ?? desc.order ?? 100,
          singleRegex,
          globalRegex,
        });
      } catch {
        // Isolate malformed regex from crashing markdown rendering
      }
    }
  }
  const sorted = out.sort((a, b) => a.effectiveOrder - b.effectiveOrder);
  compiledDescriptorsCache.set(descriptors, sorted);
  return sorted;
}

export function interpolateRuleTemplate(
  template: string,
  match: RegExpExecArray,
  ctx?: ContentMatchRuntimeContext,
): string {
  const groups = match.groups ?? {};
  return template
    .replace(/\$\(activeRepo\)/g, () => ctx?.activeRepoSlug ?? "")
    .replace(/\$<([A-Za-z0-9_]+)>/g, (_full, name: string) => {
      const val = groups[name];
      return val !== undefined ? val : "";
    })
    .replace(/\$(\d+)/g, (_full, digits: string) => {
      const idx = Number(digits);
      if (idx === 0) return match[0] ?? "";
      const val = match[idx];
      return val !== undefined ? val : "";
    });
}

function extractCapturedRepo(
  rule: ContentPatternRule,
  match: RegExpExecArray,
): string | undefined {
  const key = rule.repoMatchGroup?.trim();
  if (!key) return undefined;
  if (/^\d+$/.test(key)) {
    const val = match[Number(key)];
    return val?.trim() || undefined;
  }
  const named = match.groups?.[key];
  if (named?.trim()) return named.trim();
  if (key.includes("$")) {
    const interpolated = interpolateRuleTemplate(key, match).trim();
    return interpolated || undefined;
  }
  return undefined;
}

export function isBareUrlOrRawLabel(
  href: string,
  plainTextLabel?: string,
): boolean {
  if (plainTextLabel === undefined) return false;
  const trimmedLabel = plainTextLabel.trim();
  if (!trimmedLabel) return true;
  if (/^https?:\/\//i.test(trimmedLabel) || /^mailto:/i.test(trimmedLabel)) {
    return true;
  }
  const cleanHref = href
    .trim()
    .replace(/^https?:\/\/(?:www\.)?/i, "")
    .replace(/^mailto:/i, "")
    .replace(/\/+$/, "");
  const cleanLabel = trimmedLabel
    .replace(/^https?:\/\/(?:www\.)?/i, "")
    .replace(/\/+$/, "");
  return cleanHref.toLowerCase() === cleanLabel.toLowerCase();
}

function buildEntityMatchFromExec(
  compiled: CompiledContentPatternRule,
  match: RegExpExecArray,
  ctx: ContentMatchRuntimeContext,
  options?: {
    readonly matchedHref?: string;
    readonly plainTextLabel?: string;
  },
): ResolvedPluginEntityMatch | null {
  const { rule, pluginId, hasEntityResolver } = compiled;
  if (
    !ctx.activeRepoSlug &&
    (rule.hrefTemplate?.includes("$(activeRepo)") ||
      rule.labelTemplate.includes("$(activeRepo)") ||
      rule.entityKeyTemplate?.includes("$(activeRepo)"))
  ) {
    return null;
  }
  const capturedRepo = extractCapturedRepo(rule, match);
  const isSameRepo = Boolean(
    (capturedRepo &&
      ctx.activeRepoSlug &&
      capturedRepo.toLowerCase() === ctx.activeRepoSlug.toLowerCase()) ||
      (!capturedRepo &&
        ctx.activeRepoSlug &&
        rule.hrefTemplate?.includes("$(activeRepo)")),
  );

  const labelTpl =
    isSameRepo && rule.sameRepoLabelTemplate
      ? rule.sameRepoLabelTemplate
      : rule.labelTemplate;
  const primaryLabel =
    interpolateRuleTemplate(labelTpl, match, ctx).trim() || match[0];

  let customProseLabel: string | undefined;
  let secondaryBadge = rule.badgeTemplate
    ? interpolateRuleTemplate(rule.badgeTemplate, match, ctx).trim() || undefined
    : undefined;

  if (options?.matchedHref && options.plainTextLabel !== undefined) {
    const trimmedCustom = options.plainTextLabel.trim();
    const isRaw = isBareUrlOrRawLabel(options.matchedHref, trimmedCustom);
    if (!isRaw && !rule.replaceCustomLabel && trimmedCustom) {
      // If custom label equals or already contains the compact label (e.g. "[PR #42](...)" or "[#42](...)"),
      // keep the concise label without redundant badge duplication.
      const lowerCustom = trimmedCustom.toLowerCase();
      const lowerPrimary = primaryLabel.toLowerCase();
      if (lowerCustom === lowerPrimary) {
        customProseLabel = undefined;
      } else {
        customProseLabel = trimmedCustom;
        if (!secondaryBadge && !lowerCustom.includes(lowerPrimary)) {
          secondaryBadge = primaryLabel;
        }
      }
    }
  }

  const href = rule.hrefTemplate
    ? interpolateRuleTemplate(rule.hrefTemplate, match, ctx).trim() ||
      options?.matchedHref
    : options?.matchedHref;

  const deepLink =
    isSameRepo && rule.sameRepoDeepLinkTemplate
      ? interpolateRuleTemplate(rule.sameRepoDeepLinkTemplate, match, ctx).trim() ||
        undefined
      : undefined;

  const entityKey = rule.entityKeyTemplate
    ? interpolateRuleTemplate(rule.entityKeyTemplate, match, ctx).trim() || undefined
    : undefined;

  const fallbackTooltip = rule.tooltipTemplate
    ? interpolateRuleTemplate(rule.tooltipTemplate, match, ctx).trim() || undefined
    : undefined;

  return {
    pluginId,
    ruleId: rule.id,
    icon: rule.icon,
    ...(rule.tone ? { tone: rule.tone } : {}),
    presentation: rule.presentation ?? "chip",
    primaryLabel,
    ...(customProseLabel ? { customProseLabel } : {}),
    ...(secondaryBadge ? { secondaryBadge } : {}),
    ...(href ? { href } : {}),
    ...(deepLink ? { deepLink } : {}),
    ...(entityKey ? { entityKey } : {}),
    hasEntityResolver,
    ...(fallbackTooltip ? { fallbackTooltip } : {}),
    isSameRepo,
  };
}

export function matchPluginContentLink(
  href: string,
  plainTextLabel: string | undefined,
  compiledRules: readonly CompiledContentPatternRule[],
  ctx: ContentMatchRuntimeContext,
): ResolvedPluginEntityMatch | null {
  const trimmedHref = href.trim();
  if (!trimmedHref) return null;
  for (const compiled of compiledRules) {
    if (!compiled.rule.surfaces.includes("link")) continue;
    const match = compiled.singleRegex.exec(trimmedHref);
    if (!match) continue;
    const built = buildEntityMatchFromExec(compiled, match, ctx, {
      matchedHref: trimmedHref,
      ...(plainTextLabel !== undefined ? { plainTextLabel } : {}),
    });
    if (built) return built;
  }
  return null;
}

export function matchPluginInlineCode(
  codeText: string,
  compiledRules: readonly CompiledContentPatternRule[],
  ctx: ContentMatchRuntimeContext,
): ResolvedPluginEntityMatch | null {
  const trimmed = codeText.trim();
  if (!trimmed || trimmed.length > 160) return null;
  for (const compiled of compiledRules) {
    if (!compiled.rule.surfaces.includes("inlineCode")) continue;
    const match = compiled.singleRegex.exec(trimmed);
    if (match?.index !== 0 || match[0].length !== trimmed.length) {
      continue;
    }
    const built = buildEntityMatchFromExec(compiled, match, ctx);
    if (built) return built;
  }
  return null;
}

export function encodeEntityTokenUri(entity: ResolvedPluginEntityMatch): string {
  const params = new URLSearchParams();
  params.set("p", entity.pluginId);
  params.set("r", entity.ruleId);
  params.set("i", entity.icon);
  params.set("l", entity.primaryLabel);
  params.set("v", entity.presentation);
  if (entity.tone) params.set("t", entity.tone);
  if (entity.secondaryBadge) params.set("b", entity.secondaryBadge);
  if (entity.href) params.set("u", entity.href);
  if (entity.deepLink) params.set("d", entity.deepLink);
  if (entity.entityKey) params.set("k", entity.entityKey);
  if (entity.hasEntityResolver) params.set("e", "1");
  if (entity.fallbackTooltip) params.set("tt", entity.fallbackTooltip);
  if (entity.isSameRepo) params.set("sr", "1");
  return `${MIRA_ENTITY_SCHEME}token?${params.toString()}`;
}

export function decodeEntityTokenUri(
  rawHref: string,
): ResolvedPluginEntityMatch | null {
  if (!rawHref.startsWith(MIRA_ENTITY_SCHEME)) return null;
  const qIdx = rawHref.indexOf("?");
  if (qIdx < 0) return null;
  const params = new URLSearchParams(rawHref.slice(qIdx + 1));
  const pluginId = params.get("p") ?? "";
  const ruleId = params.get("r") ?? "";
  const icon = params.get("i") ?? "puzzle";
  const primaryLabel = params.get("l") ?? "";
  if (!pluginId || !primaryLabel) return null;
  const toneRaw = params.get("t");
  const tone =
    toneRaw === "default" ||
    toneRaw === "brand" ||
    toneRaw === "success" ||
    toneRaw === "warning" ||
    toneRaw === "danger"
      ? toneRaw
      : undefined;
  const presentation = params.get("v") === "inline" ? "inline" : "chip";
  const secondaryBadge = params.get("b") ?? undefined;
  const href = params.get("u") ?? undefined;
  const deepLink = params.get("d") ?? undefined;
  const entityKey = params.get("k") ?? undefined;
  const hasEntityResolver = params.get("e") === "1";
  const fallbackTooltip = params.get("tt") ?? undefined;
  const isSameRepo = params.get("sr") === "1";

  return {
    pluginId,
    ruleId,
    icon,
    ...(tone ? { tone } : {}),
    presentation,
    primaryLabel,
    ...(secondaryBadge ? { secondaryBadge } : {}),
    ...(href ? { href } : {}),
    ...(deepLink ? { deepLink } : {}),
    ...(entityKey ? { entityKey } : {}),
    hasEntityResolver,
    ...(fallbackTooltip ? { fallbackTooltip } : {}),
    isSameRepo,
  };
}

function isSafeTextTokenBoundary(
  text: string,
  start: number,
  end: number,
): boolean {
  if (start > 0) {
    const prev = text[start - 1]!;
    // Avoid matching mid-URL, mid-path, or mid-identifier
    if (/[A-Za-z0-9_:/@#.-]/.test(prev)) {
      return false;
    }
  }
  if (end < text.length) {
    const next = text[end]!;
    if (/[A-Za-z0-9_/-]/.test(next)) {
      return false;
    }
  }
  return true;
}

export function findContentTextTokenSpans(
  text: string,
  compiledRules: readonly CompiledContentPatternRule[],
  ctx: ContentMatchRuntimeContext,
): readonly TextTokenSpan[] {
  if (!text || text.length < 3) return [];
  const candidates: Array<TextTokenSpan & { readonly order: number }> = [];

  for (const compiled of compiledRules) {
    if (!compiled.rule.surfaces.includes("text")) continue;
    const re = compiled.globalRegex;
    re.lastIndex = 0;
    let match = re.exec(text);
    let guard = 0;
    while (match !== null && guard < 100) {
      guard += 1;
      const full = match[0];
      if (!full) {
        re.lastIndex += 1;
        match = re.exec(text);
        continue;
      }
      const start = match.index;
      const end = start + full.length;
      if (isSafeTextTokenBoundary(text, start, end)) {
        const entity = buildEntityMatchFromExec(compiled, match, ctx);
        if (entity) {
          candidates.push({
            start,
            end,
            raw: full,
            entityUri: encodeEntityTokenUri(entity),
            order: compiled.effectiveOrder,
          });
        }
      }
      match = re.exec(text);
    }
  }

  for (const tokenizer of sortedTextTokenizers) {
    const spans = tokenizer.tokenize(text, ctx);
    for (const span of spans) {
      candidates.push({ ...span, order: tokenizer.order });
    }
  }

  if (candidates.length === 0) return [];

  // Sort by priority order first, then start index, then longer match
  candidates.sort((a, b) => {
    if (a.start !== b.start) return a.start - b.start;
    if (a.order !== b.order) return a.order - b.order;
    return b.end - b.start - (a.end - a.start);
  });

  // Greedily pick non-overlapping spans
  const accepted: TextTokenSpan[] = [];
  let cursor = 0;
  for (const c of candidates) {
    if (c.start < cursor) continue;
    accepted.push({
      start: c.start,
      end: c.end,
      raw: c.raw,
      entityUri: c.entityUri,
    });
    cursor = c.end;
  }
  return accepted;
}

interface MdastNodeLike {
  type: string;
  value?: string;
  url?: string;
  children?: MdastNodeLike[];
}

const SKIP_TEXT_TOKEN_PARENTS = new Set([
  "code",
  "inlineCode",
  "link",
  "linkReference",
  "image",
  "imageReference",
  "definition",
  "html",
  "math",
  "inlineMath",
]);

/**
 * Zero-dependency Remark AST plugin that converts matched plain-text entity tokens
 * (contributed via `ui.content` `text` rules or L5 `registerTextTokenizer`) into
 * phrasing `link` nodes with `mira-entity://` URIs, leaving code blocks, inline code,
 * existing links, HTML, and math untouched.
 */
export function createRemarkContentTextTokens(
  getSnapshot: () => {
    readonly rules: readonly CompiledContentPatternRule[];
    readonly ctx: ContentMatchRuntimeContext;
  },
) {
  return function remarkContentTextTokens() {
    return (tree: MdastNodeLike) => {
      const { rules, ctx } = getSnapshot();
      const hasTextRules =
        rules.some((r) => r.rule.surfaces.includes("text")) ||
        textTokenizers.size > 0;
      if (!hasTextRules) return;

      const walk = (node: MdastNodeLike) => {
        if (SKIP_TEXT_TOKEN_PARENTS.has(node.type) || !Array.isArray(node.children)) {
          return;
        }
        for (let i = 0; i < node.children.length; i++) {
          const child = node.children[i]!;
          if (child.type === "text" && typeof child.value === "string") {
            const spans = findContentTextTokenSpans(child.value, rules, ctx);
            if (spans.length === 0) continue;
            const replacement: MdastNodeLike[] = [];
            let pos = 0;
            for (const span of spans) {
              if (span.start > pos) {
                replacement.push({
                  type: "text",
                  value: child.value.slice(pos, span.start),
                });
              }
              replacement.push({
                type: "link",
                url: span.entityUri,
                children: [{ type: "text", value: span.raw }],
              });
              pos = span.end;
            }
            if (pos < child.value.length) {
              replacement.push({
                type: "text",
                value: child.value.slice(pos),
              });
            }
            node.children.splice(i, 1, ...replacement);
            i += replacement.length - 1;
          } else {
            walk(child);
          }
        }
      };

      walk(tree);
    };
  };
}

export function formatCompactExternalUrl(rawHref: string): {
  readonly domain: string;
  readonly compactPath: string | null;
  readonly display: string;
} {
  try {
    const parsed = new URL(rawHref.trim());
    const domain = parsed.hostname.replace(/^www\./i, "") || rawHref;
    const segments = parsed.pathname
      .split("/")
      .filter(Boolean)
      .map((seg) => {
        try {
          return decodeURIComponent(seg);
        } catch {
          return seg;
        }
      });

    if (segments.length === 0) {
      return { domain, compactPath: null, display: domain };
    }
    if (segments.length === 1) {
      const only = segments[0]!;
      const shortOnly = only.length > 26 ? `${only.slice(0, 24)}…` : only;
      return {
        domain,
        compactPath: `/${shortOnly}`,
        display: `${domain}/${shortOnly}`,
      };
    }
    if (segments.length === 2) {
      const joined = `${segments[0]}/${segments[1]}`;
      if (joined.length <= 28) {
        return {
          domain,
          compactPath: `/${joined}`,
          display: `${domain}/${joined}`,
        };
      }
    }
    const tail = segments[segments.length - 1]!;
    const shortTail = tail.length > 24 ? `${tail.slice(0, 22)}…` : tail;
    return {
      domain,
      compactPath: `/…/${shortTail}`,
      display: `${domain}/…/${shortTail}`,
    };
  } catch {
    return { domain: rawHref, compactPath: null, display: rawHref };
  }
}

export interface ParsedMiraInternalLink {
  readonly kind:
    | "page"
    | "settings"
    | "workspace"
    | "new"
    | "plugin"
    | "external"
    | "other";
  readonly segments: readonly string[];
  readonly query: Readonly<Record<string, string>>;
  readonly canonicalUri: string;
}

export function parseMiraInternalLink(
  rawHref: string,
): ParsedMiraInternalLink | null {
  const trimmed = rawHref.trim();
  if (!trimmed) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  const protocol = parsed.protocol.toLowerCase();
  let rawSegments: string[];
  let canonicalUri = trimmed;

  if (protocol === "mira:" || protocol === "mira-dev:") {
    rawSegments = [
      ...(parsed.hostname ? [parsed.hostname] : []),
      ...parsed.pathname.split("/").filter(Boolean),
    ];
    if (protocol === "mira-dev:") {
      const cleanParams = new URLSearchParams(parsed.searchParams);
      cleanParams.delete("sig");
      cleanParams.delete("exp");
      const qs = cleanParams.toString();
      canonicalUri = `mira://${rawSegments.join("/")}${qs ? `?${qs}` : ""}`;
    }
  } else if (
    (protocol === "http:" || protocol === "https:") &&
    (parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "localhost" ||
      parsed.hostname === "[::1]") &&
    (parsed.pathname.startsWith("/open/") ||
      parsed.pathname.startsWith("/open-done/"))
  ) {
    const openPrefix = parsed.pathname.startsWith("/open-done/")
      ? "/open-done/"
      : "/open/";
    rawSegments = parsed.pathname
      .slice(openPrefix.length)
      .split("/")
      .filter(Boolean);
    const cleanParams = new URLSearchParams(parsed.searchParams);
    cleanParams.delete("sig");
    cleanParams.delete("exp");
    cleanParams.delete("_");
    const qs = cleanParams.toString();
    canonicalUri = `mira://${rawSegments.join("/")}${qs ? `?${qs}` : ""}`;
  } else {
    return null;
  }

  if (rawSegments.length === 0) return null;

  const segments = rawSegments.map((seg) => {
    try {
      return decodeURIComponent(seg);
    } catch {
      return seg;
    }
  });

  // `session` routes are handled by `parseInlineSessionRef` / `InlineSessionChip`
  if (segments[0]?.toLowerCase() === "session") {
    return null;
  }

  const query: Record<string, string> = {};
  for (const [k, v] of parsed.searchParams.entries()) {
    if (k === "sig" || k === "exp" || k === "_") continue;
    query[k] = v;
  }

  const head = (segments[0] ?? "").toLowerCase();
  const kind: ParsedMiraInternalLink["kind"] =
    head === "page"
      ? "page"
      : head === "settings"
        ? "settings"
        : head === "workspace"
          ? "workspace"
          : head === "new"
            ? "new"
            : head === "plugin"
              ? "plugin"
              : head === "external"
                ? "external"
                : "other";

  return { kind, segments, query, canonicalUri };
}

const GITHUB_PATH_SLUG_RE = /\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)(?:\/|$)/i;

export function inferRepoSlugFromWorkspacePath(cwd?: string): string | undefined {
  if (!cwd) return undefined;
  const normalized = cwd.replace(/\\/g, "/");
  const match = GITHUB_PATH_SLUG_RE.exec(normalized);
  return match?.[1] ? match[1].replace(/\.git$/i, "") : undefined;
}
