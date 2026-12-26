export interface TeamClassificationSignals {
  readonly issueCount: number;
  readonly mentionedPaths: readonly string[];
  readonly mentionedModules: readonly string[];
  readonly promptLength: number;
  readonly multiTaskMarkers: number;
  readonly reviewRequested: boolean;
}

export interface TeamModeSuggestionResult {
  readonly suggest: boolean;
  readonly confidence: "high" | "medium" | "low";
  readonly reason: string;
  readonly signals: TeamClassificationSignals;
}

const URL_RE = /\bhttps?:\/\/[^\s)>"']+/gi;
const ISSUE_HASH_RE =
  /(?:^|[^\w/])(?:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)?#(\d{1,7})\b/g;
const ISSUE_WORD_RE = /\bissue[\s#-]+(\d{1,7})\b/gi;
// Boundaries are "not a path character" rather than an ASCII separator list so
// CJK punctuation (、，。) between paths still splits them.
const PATH_TOKEN_RE =
  /(?<![A-Za-z0-9_.\/@-])(?:\.\/)?((?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]*[A-Za-z0-9_-])/g;
const SCOPED_PACKAGE_RE = /(?:^|[\s`"'([,])(@[a-z0-9-]+\/[a-z0-9._-]+)\b/gi;
const MULTI_TASK_LINE_RE = /^\s*(?:\d+[.)]|[-*•])\s+\S/gm;
const REVIEW_REQUEST_RE =
  /\b(?:review|audit|security\s+check|cross-module|architect(?:ure)?|refactor)\b|评审|审查|重构|跨模块/i;

const WORKSPACE_ROOT_DIRS = new Set([
  "packages",
  "plugins",
  "apps",
  "adapters",
  "services",
  "modules",
  "libs",
]);

function extractModuleKey(filePath: string): string {
  const cleaned = filePath.replace(/^\.\//, "").replace(/^\/+/, "");
  const parts = cleaned.split("/").filter(Boolean);
  if (parts.length === 0) return cleaned;
  if (parts.length >= 2 && WORKSPACE_ROOT_DIRS.has(parts[0]!.toLowerCase())) {
    return `${parts[0]}/${parts[1]}`;
  }
  return parts[0]!;
}

/**
 * Extracts deterministic complexity signals from a prompt for sizing and
 * team-mode suggestion hints.
 */
export function extractTeamClassificationSignals(
  prompt: string,
): TeamClassificationSignals {
  const trimmed = prompt.trim();
  const withoutUrls = trimmed.replace(URL_RE, " ");

  const issues = new Set<number>();
  for (const match of withoutUrls.matchAll(ISSUE_HASH_RE)) {
    const idx = match.index ?? 0;
    const prefix = withoutUrls.slice(Math.max(0, idx - 24), idx + 1);
    if (/\b(?:PR|pull\s+request)\s*$/i.test(prefix.trimEnd())) {
      continue;
    }
    const num = Number(match[1]);
    if (Number.isInteger(num) && num > 0) issues.add(num);
  }
  for (const match of withoutUrls.matchAll(ISSUE_WORD_RE)) {
    const num = Number(match[1]);
    if (Number.isInteger(num) && num > 0) issues.add(num);
  }

  const paths = new Set<string>();
  const modules = new Set<string>();
  for (const match of withoutUrls.matchAll(PATH_TOKEN_RE)) {
    const candidate = match[1]?.trim();
    if (!candidate) continue;
    // Skip date-like or fraction-like tokens such as 2026/12/08 or 1/2
    if (/^\d+(?:\/\d+)+$/.test(candidate)) continue;
    // Skip mime-like pairs such as text/plain, application/json
    if (/^(?:text|application|image|audio|video)\/[a-z0-9.+-]+$/i.test(candidate)) {
      continue;
    }
    paths.add(candidate);
    modules.add(extractModuleKey(candidate));
  }
  for (const match of withoutUrls.matchAll(SCOPED_PACKAGE_RE)) {
    const pkg = match[1]?.trim();
    if (pkg) modules.add(pkg);
  }

  const multiTaskMarkers = (trimmed.match(MULTI_TASK_LINE_RE) ?? []).length;
  const reviewRequested = REVIEW_REQUEST_RE.test(trimmed);

  return {
    issueCount: issues.size,
    mentionedPaths: [...paths],
    mentionedModules: [...modules],
    promptLength: trimmed.length,
    multiTaskMarkers,
    reviewRequested,
  };
}

/**
 * Deterministic opening-prompt evaluator for suggesting team mode (hint only;
 * merge rigor is computed deterministically by `team-rigor.ts`).
 */
export function evaluateTeamModeSuggestion(
  prompt: string,
): TeamModeSuggestionResult {
  const signals = extractTeamClassificationSignals(prompt);

  if (signals.promptLength === 0) {
    return {
      suggest: false,
      confidence: "high",
      reason: "empty prompt",
      signals,
    };
  }

  if (signals.issueCount >= 2) {
    return {
      suggest: true,
      confidence: "high",
      reason: `multiple issues referenced (${signals.issueCount})`,
      signals,
    };
  }

  if (signals.mentionedModules.length >= 3) {
    return {
      suggest: true,
      confidence: "high",
      reason: `spans ${signals.mentionedModules.length} modules`,
      signals,
    };
  }

  if (signals.mentionedPaths.length >= 5) {
    return {
      suggest: true,
      confidence: "high",
      reason: `mentions ${signals.mentionedPaths.length} paths`,
      signals,
    };
  }

  if (
    signals.promptLength >= 1500 &&
    (signals.mentionedModules.length >= 2 || signals.multiTaskMarkers >= 4)
  ) {
    return {
      suggest: true,
      confidence: "high",
      reason: "large multi-part prompt",
      signals,
    };
  }

  if (
    signals.promptLength < 220 &&
    signals.issueCount <= 1 &&
    signals.mentionedPaths.length <= 1 &&
    signals.mentionedModules.length <= 1 &&
    signals.multiTaskMarkers <= 1 &&
    !signals.reviewRequested
  ) {
    return {
      suggest: false,
      confidence: "high",
      reason: "small single-focus task",
      signals,
    };
  }

  if (
    signals.mentionedModules.length >= 2 ||
    signals.mentionedPaths.length >= 2 ||
    signals.multiTaskMarkers >= 3 ||
    signals.reviewRequested ||
    signals.promptLength >= 600
  ) {
    return {
      suggest: true,
      confidence: "medium",
      reason: "moderate multi-step or cross-file scope",
      signals,
    };
  }

  return {
    suggest: false,
    confidence: "low",
    reason: "borderline single-task prompt",
    signals,
  };
}

/**
 * Returns whether the opening prompt signals suggest enabling team mode (hint only;
 * merge rigor is computed deterministically by `team-rigor.ts`).
 */
export function shouldSuggestTeamMode(prompt: string): boolean {
  return evaluateTeamModeSuggestion(prompt).suggest;
}
