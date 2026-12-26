import { i18n } from "../i18n/index.ts";

export type NotificationStatusKind =
  | "done"
  | "needs_user"
  | "waiting_approval"
  | "waiting_input"
  | "blocked"
  | "stalled"
  | "error"
  | "teamAlert";

export interface NotificationSessionContext {
  readonly id?: string;
  readonly title?: string;
  readonly cwd?: string;
  readonly projectCwd?: string;
  readonly worktree?: {
    readonly repoRoot?: string;
  };
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface FormatSystemNotificationInput {
  readonly statusKind: NotificationStatusKind;
  readonly session?: NotificationSessionContext;
  readonly rawTitle?: string;
  readonly rawBody?: string;
  readonly sourceLabel?: string;
  readonly projectCwd?: string;
}

export interface FormattedSystemNotification {
  readonly title: string;
  readonly subtitle?: string;
  readonly body: string;
  readonly threadId?: string;
}

/** Max visual width for single-line macOS banner title next to timestamp (~18 CJK / 36 ASCII). */
const MAX_TITLE_UNITS = 36;
/** Max visual width for single-line macOS banner subtitle (~21 CJK / 42 ASCII). */
const MAX_SUBTITLE_UNITS = 42;
/** Max visual width for concise 1–2 line notification body (~46 CJK / 92 ASCII). */
const MAX_BODY_UNITS = 92;

const SCHEDULE_SUFFIX_RE =
  /^(?:每日检查|定时检查|自动巡检|每日巡检|定期检查|每小时|每日|每周|daily(?:\s+check)?|hourly|weekly|scheduled(?:\s+check)?)$/i;

function charUnits(ch: string): number {
  const code = ch.codePointAt(0) ?? 0;
  // Wide CJK / fullwidth scripts occupy roughly 2x Latin glyph width in SF Pro / PingFang.
  if (
    (code >= 0x1100 && code <= 0x115f) ||
    (code >= 0x2e80 && code <= 0xa4cf && code !== 0x303f) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe10 && code <= 0xfe6f) ||
    (code >= 0xff01 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6)
  ) {
    return 2;
  }
  return 1;
}

export function measureVisualUnits(text: string): number {
  let total = 0;
  for (const ch of text) {
    total += charUnits(ch);
  }
  return total;
}

function truncateByVisualUnits(text: string, maxUnits: number): string {
  const trimmed = text.trim();
  if (measureVisualUnits(trimmed) <= maxUnits) {
    return trimmed;
  }
  const budget = Math.max(4, maxUnits - 1);
  let acc = 0;
  let cutIndex = 0;
  let lastBreakIndex = -1;
  let lastBreakUnits = 0;

  let i = 0;
  for (const ch of trimmed) {
    const nextUnits = acc + charUnits(ch);
    if (nextUnits > budget) {
      break;
    }
    acc = nextUnits;
    i += ch.length;
    cutIndex = i;
    if (/[\s·:：,，、;；/|+()-]/.test(ch)) {
      lastBreakIndex = i - ch.length;
      lastBreakUnits = acc - charUnits(ch);
    }
  }

  // Prefer breaking at natural delimiter/space if it keeps at least 65% of the budget
  // and avoids leaving a single trailing ASCII fragment or mid-word split.
  const sliceEnd =
    lastBreakIndex > 0 && lastBreakUnits >= budget * 0.65
      ? lastBreakIndex
      : cutIndex;

  const head = trimmed
    .slice(0, sliceEnd)
    .replace(/[\s·:：,，、;；/|+(-]+$/u, "")
    .trim();
  return head ? `${head}…` : `${trimmed.slice(0, cutIndex)}…`;
}

export function extractProjectLabel(
  session?: NotificationSessionContext,
  fallbackCwd?: string,
): string | undefined {
  const rawPath =
    session?.projectCwd?.trim() ||
    session?.worktree?.repoRoot?.trim() ||
    session?.cwd?.trim() ||
    fallbackCwd?.trim();
  if (!rawPath) return undefined;

  const normalized = rawPath.replace(/\\/g, "/").replace(/\/+$/, "");
  if (!normalized || normalized === "/" || normalized === "~") {
    return undefined;
  }
  const base = normalized.slice(normalized.lastIndexOf("/") + 1).trim();
  if (!base || base === "." || base === ".." || base === "Users" || base === "home") {
    return undefined;
  }
  return base;
}

/**
 * Compacts verbose automation labels like `"运行洞察 · 每日检查"` into `"运行洞察"`
 * so the subtitle stays crisp without schedule-cadence boilerplate.
 */
export function compactSourceLabel(rawSource: string | undefined): string | undefined {
  if (!rawSource) return undefined;
  const cleaned = rawSource.replace(/\s+/g, " ").trim();
  if (!cleaned) return undefined;
  const parts = cleaned
    .split(/\s*·\s*/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length >= 2) {
    const tail = parts[parts.length - 1]!;
    if (SCHEDULE_SUFFIX_RE.test(tail) || measureVisualUnits(cleaned) > 16) {
      return parts[0]!;
    }
  }
  return cleaned;
}

/**
 * Splits a composite session title like `"运行洞察 · 每日检查: 重复出现的工具错误: eval"`
 * into `{ subject: "重复出现的工具错误: eval", sourceLabel: "运行洞察" }`.
 */
export function splitTitleAndSource(
  rawTitle: string | undefined,
  metadata?: Readonly<Record<string, unknown>>,
): { readonly subject: string; readonly sourceLabel?: string } {
  const cleanRaw = stripInlineMarkdown(rawTitle ?? "")
    .replace(/\s+/g, " ")
    .trim();
  const metaAutoName =
    typeof metadata?.automationName === "string"
      ? metadata.automationName.replace(/\s+/g, " ").trim()
      : "";

  if (!cleanRaw) {
    return {
      subject: compactSourceLabel(metaAutoName) || "Mira",
    };
  }

  if (metaAutoName) {
    if (cleanRaw === metaAutoName) {
      return { subject: compactSourceLabel(metaAutoName) || cleanRaw };
    }
    for (const sep of [": ", "：", ":"]) {
      const prefix = `${metaAutoName}${sep}`;
      if (cleanRaw.startsWith(prefix)) {
        const rest = cleanRaw.slice(prefix.length).trim();
        if (rest) {
          return {
            subject: rest,
            sourceLabel: compactSourceLabel(metaAutoName),
          };
        }
      }
    }
  }

  // Fallback for cold sessions whose title carries `<source> · <cadence>: <item>`
  const compositeMatch = /^([^:：]{2,20}?\s*·\s*[^:：]{2,16})[:：]\s*(.+)$/u.exec(cleanRaw);
  if (compositeMatch) {
    const prefix = compositeMatch[1]!.trim();
    const rest = compositeMatch[2]!.trim();
    if (rest) {
      return {
        subject: rest,
        sourceLabel: compactSourceLabel(prefix),
      };
    }
  }

  return {
    subject: cleanRaw,
    ...(metaAutoName ? { sourceLabel: compactSourceLabel(metaAutoName) } : {}),
  };
}

function stripInlineMarkdown(text: string): string {
  return (
    text
      // Replace fenced code blocks with their first non-empty line or nothing
      .replace(/```[^\n]*\n([\s\S]*?)```/g, (_m, inner: string) => {
        const firstLine = inner
          .split("\n")
          .map((l) => l.trim())
          .find(Boolean);
        return firstLine ?? "";
      })
      // Markdown links: [label](url) -> keep url when label is just url, otherwise label
      .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, label: string, url: string) => {
        const trimmedLabel = label.trim();
        return /^https?:\/\//i.test(trimmedLabel) ? url : trimmedLabel;
      })
      // Inline code & emphasis
      .replace(/`([^`]+)`/g, "$1")
      .replace(/\*\*([^*]+)\*\*/g, "$1")
      .replace(/__([^_]+)__/g, "$1")
      // Leading markdown heading / bullet markers per line
      .replace(/^[ \t]*(?:#{1,6}\s+|[-*•]\s+|\d+\.\s+)/gm, "")
  );
}

function humanizeUrls(text: string): string {
  // 1. GitHub Issue URLs -> `#N` if preceded by `Issue`, else `Issue #N`
  let next = text.replace(
    /((?:issue|问题)\s*)?https?:\/\/github\.com\/[^/\s）)]+\/[^/\s）)]+\/issues\/(\d+)(?:[/?#][^\s）)，。；,;]*)?/giu,
    (match, prefix: string | undefined, num: string) => {
      if (prefix) {
        return `${prefix.trim()} #${num}`;
      }
      return match.startsWith(" ") ? ` Issue #${num}` : `Issue #${num}`;
    },
  );

  // 2. GitHub PR URLs -> `#N` if preceded by `PR` / `Pull Request`, else `PR #N`
  next = next.replace(
    /((?:pull\s+request|pr)\s*)?https?:\/\/github\.com\/[^/\s）)]+\/[^/\s）)]+\/pull\/(\d+)(?:[/?#][^\s）)，。；,;]*)?/giu,
    (_match, prefix: string | undefined, num: string) => {
      if (prefix) {
        return `${prefix.trim()} #${num}`;
      }
      return `PR #${num}`;
    },
  );

  // 3. Remaining bare URLs: strip unless nothing else would remain
  const withoutBareUrls = next
    .replace(/\s*https?:\/\/[^\s）)，。；,;]+/giu, "")
    .trim();
  if (withoutBareUrls.length > 0) {
    return withoutBareUrls;
  }

  // When the whole body WAS a bare URL, keep only its hostname
  return next.replace(/https?:\/\/([^/\s?#]+)[^\s]*/giu, "$1").trim();
}

function stripMetadataParensAndPaths(text: string): string {
  return (
    text
      // Parenthetical labels, tags, or commit hashes: `（标签 mira:insights）`, `(1fed8ba)`, `(commit 791598b)`
      .replace(
        /\s*[（(]\s*(?:标签|(?:labels?|tags?|commit|sha)\b)[^）)]*[）)]/giu,
        "",
      )
      .replace(/\s*[（(]\s*[0-9a-f]{7,40}\s*[）)]/giu, "")
      // Collapse multi-segment repo/filesystem file paths (`packages/app/src/tools/eval-tool.ts` -> `eval-tool.ts`)
      .replace(
        /(?:~\/|\/|\.\.?\/|[A-Za-z0-9_.-]+\/)(?:[A-Za-z0-9_.-]+\/)+([A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,10})\b/g,
        "$1",
      )
  );
}

function isCeremonyClause(clause: string): boolean {
  const c = clause.trim();
  if (!c) return true;
  return (
    // Pure "no duplicate issue" preamble
    /^(?:无|未发现|没有)重复\s*(?:issue|问题)$/iu.test(c) ||
    // Pure "body includes evidence"
    /^(?:正文|描述)?(?:含|附带?|包含)证据$/u.test(c) ||
    // Pure commit/push ceremony: `commit 791598b 推送至 main`, `已推送至 main`, `已提交并推送`
    /^commit\s+[0-9a-f]{6,40}\b.*$/iu.test(c) ||
    /^(?:已)?(?:提交并)?推送(?:\s*至\s*[\w./-]+)?(?:\s*并关闭\s*(?:issue|pr|问题))?$/iu.test(c) ||
    // Pure test pass ceremony: `测试通过`, `测试 6/6 通过`, `端到端集成测试验证通过`, `all tests passed`
    /^(?:所有|全部|端到端|集成|单元|端到端集成)?测试(?:\s*\d+\s*\/\s*\d+)?\s*(?:全部|均|已|验证)?通过$/u.test(c) ||
    /^(?:all\s+)?(?:\d+\/\d+\s+)?(?:unit\s+|integration\s+|e2e\s+)?tests?\s+(?:have\s+)?pass(?:ed|ing)?$/iu.test(c) ||
    // Pure issue close / claim lock ceremony
    /^(?:并)?(?:issue\s*已关闭|已关闭\s*issue)(?:并释放认领锁)?$/iu.test(c) ||
    /^(?:并)?释放认领锁$/u.test(c)
  );
}

function trimClauseTailNoise(clause: string): string {
  return (
    clause
      // Leading inline boilerplate inside a merged clause: `正文含证据、定位到...` -> `定位到...`
      .replace(/^(?:正文|描述)?(?:含|附带?|包含)证据[、，,\s]+/u, "")
      // Trailing `并写入 transcript` / `并释放认领锁` / `已推送并关闭 Issue` when tacked onto a substantive clause
      .replace(/(?:，|\s)*(?:并写入\s*transcript|并释放认领锁)$/iu, "")
      .trim()
  );
}

/**
 * Distills a verbose session/plugin message into a crisp, scannable 1–2 line takeaway
 * suitable for OS notification banners (removing raw URLs, deep paths, commit SHAs,
 * repeated Issue numbers, and process ceremony).
 */
export function distillNotificationBody(
  rawBody: string,
  options?: {
    readonly title?: string;
    readonly statusKind?: NotificationStatusKind;
  },
): string {
  if (!rawBody?.trim()) {
    return "";
  }

  let text = stripInlineMarkdown(rawBody);
  text = text
    .split(/\r?\n+/)
    .map((line) => line.trim())
    .filter(Boolean)
    .join("，");
  text = humanizeUrls(text);
  text = stripMetadataParensAndPaths(text);
  text = text.replace(/\s+/g, " ").trim();

  const title = options?.title?.trim() ?? "";
  if (title) {
    // Strip verbatim leading title echo (`<title>: <body>`)
    for (const sep of ["：", ": ", " - ", " — "]) {
      if (text.startsWith(`${title}${sep}`)) {
        const rest = text.slice(title.length + sep.length).trim();
        if (rest) {
          text = rest;
          break;
        }
      }
    }

    // If title already identifies `#N` (e.g. `#2 重复出现的工具错误: bash`),
    // drop redundant leading `Issue #2 已修复并关闭：` / `#2 已完成：` echo.
    const issueNums = [...title.matchAll(/#(\d+)\b/g)].map((m) => m[1]!);
    for (const num of issueNums) {
      const echoRe = new RegExp(
        `^(?:(?:issue|pr|pull\\s+request|问题)\\s*)?#${num}\\b\\s*(?:(?:已修复并关闭|已完成并关闭|已修复|已完成|已解决|已关闭|fixed|completed|done|resolved|closed)\\s*[:：]\\s*)?`,
        "iu",
      );
      const stripped = text.replace(echoRe, "").trim();
      if (stripped && stripped !== text) {
        text = stripped;
        break;
      }
    }
  }

  // When subtitle already communicates completion (`done`), strip bare `已完成：` / `已修复：` prefix
  if (options?.statusKind === "done") {
    const stripped = text
      .replace(
        /^(?:已修复并关闭|已完成并关闭|已修复|已完成|已解决|done|fixed|completed)\s*[:：]\s*/iu,
        "",
      )
      .trim();
    if (stripped) {
      text = stripped;
    }
  }

  // Split into clauses on sentence/clause punctuation (avoiding decimals or `6/6`)
  const rawClauses = text
    .split(/(?:[，；。]|[,;.]\s+)\s*/u)
    .map((c) => c.replace(/[。.;；,，]+$/u, "").trim())
    .filter(Boolean);

  if (rawClauses.length === 0) {
    return truncateByVisualUnits(text, MAX_BODY_UNITS);
  }

  const cleanedClauses = rawClauses
    .map(trimClauseTailNoise)
    .filter(Boolean);
  const substantive = cleanedClauses.filter((c) => !isCeremonyClause(c));
  const chosenPool = substantive.length > 0 ? substantive : cleanedClauses;

  const isCjkJoin = /[\u4e00-\u9fff]/.test(chosenPool[0]!);
  const joiner = isCjkJoin ? "，" : "; ";

  const selected: string[] = [];
  for (const clause of chosenPool) {
    if (selected.length === 0) {
      selected.push(clause);
      continue;
    }
    const candidate = `${selected.join(joiner)}${joiner}${clause}`;
    if (measureVisualUnits(candidate) > MAX_BODY_UNITS) {
      break;
    }
    selected.push(clause);
  }

  const joined = selected.join(joiner).replace(/[，,;；。\s]+$/u, "").trim();
  return truncateByVisualUnits(joined, MAX_BODY_UNITS);
}

function resolveStatusLabel(statusKind: NotificationStatusKind): string {
  return i18n.t(`desktopNotify.status.${statusKind}`);
}

function resolveFallbackBody(statusKind: NotificationStatusKind): string {
  return i18n.t(`desktopNotify.fallback.${statusKind}`);
}

function normLower(s: string | undefined): string {
  return (s ?? "").trim().toLowerCase();
}

export function composeNotificationSubtitle(params: {
  readonly statusLabel?: string;
  readonly projectLabel?: string;
  readonly sourceLabel?: string;
  readonly title: string;
}): string | undefined {
  const parts: string[] = [];
  const titleLower = normLower(params.title);

  const pushUnique = (candidate: string | undefined, checkTitleSubstring = false) => {
    const clean = candidate?.trim();
    if (!clean) return;
    const lower = clean.toLowerCase();
    if (lower === titleLower) return;
    if (checkTitleSubstring && titleLower.includes(lower)) return;
    if (parts.some((existing) => existing.toLowerCase() === lower)) return;
    parts.push(clean);
  };

  pushUnique(params.statusLabel, true);
  pushUnique(params.projectLabel, false);
  pushUnique(params.sourceLabel, true);

  if (parts.length === 0) return undefined;
  return truncateByVisualUnits(parts.join(" · "), MAX_SUBTITLE_UNITS);
}

/**
 * Produces a cohesive 3-tier system notification (`title` / `subtitle` / `body` + `threadId`)
 * for desktop OS delivery.
 */
export function formatSystemNotification(
  input: FormatSystemNotificationInput,
): FormattedSystemNotification {
  const baseTitle = input.rawTitle?.trim() || input.session?.title?.trim() || "";
  const { subject, sourceLabel: extractedSource } = splitTitleAndSource(
    baseTitle,
    input.session?.metadata,
  );
  const title = truncateByVisualUnits(subject || "Mira", MAX_TITLE_UNITS);

  const projectLabel = extractProjectLabel(input.session, input.projectCwd);
  const sourceLabel = compactSourceLabel(input.sourceLabel) ?? extractedSource;
  const statusLabel = resolveStatusLabel(input.statusKind);

  const subtitle = composeNotificationSubtitle({
    statusLabel,
    projectLabel,
    sourceLabel,
    title,
  });

  const distilled = distillNotificationBody(input.rawBody ?? "", {
    title,
    statusKind: input.statusKind,
  });
  const body = distilled || resolveFallbackBody(input.statusKind);

  const threadSegments = ["mira", projectLabel || "app", sourceLabel].filter(Boolean);
  const threadId = threadSegments.join(":");

  return {
    title,
    ...(subtitle ? { subtitle } : {}),
    body,
    threadId,
  };
}
