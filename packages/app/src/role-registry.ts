import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Kernel } from "@mira/kernel";
import type { ModelRef, ThinkingLevel } from "@mira/runtime-api";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { relaxOutputSchemaForVerdictChannel } from "./agent-verdict.ts";
import {
  externalProjectAgentsDir,
  inferMiraHomeDir,
  isValidThinkingLevel,
  resolveMiraHomeDir,
  type MiraConfigStore,
} from "./mira-config.ts";
import {
  formatModelRefString,
  sortModelRolesByOrder,
  parseModelRefString,
  type ModelService,
} from "./model-service.ts";
import {
  readAgentsParityConfig,
  readModelRolesConfig,
  readRoleEffectiveGuardrails,
  readTeamParityConfig,
  resolveLayeredConfigService,
  type RoleEffectiveGuardrails,
} from "./parity-config.ts";
import {
  BUILTIN_PROMPT_TEMPLATES,
  checkApprovedModelOverride,
  isValidPromptTemplateId,
  resolvePromptLanguage,
  type ApprovedModelEntry,
  type PromptLanguage,
  type PromptTemplateRegistry,
} from "./config/index.ts";
import { buildCoreToolPolicy } from "./tools/tool-policy.ts";

export const ROLE_EXTENSION_POINT_ID = "role";

export type RoleDiscoverySource =
  | "local-mira"
  | "project-mira"
  | "project-omp"
  | "user-mira"
  | "user-omp"
  | "config-path"
  | "plugin"
  | "builtin";

export type TaskEffort = "lo" | "med" | "hi" | "low" | "medium" | "high";

import {
  isToolExcludedForSubagentRole,
  READ_ONLY_TOOL_NAMES,
} from "./session/session-helpers.ts";
export { isToolExcludedForSubagentRole, READ_ONLY_TOOL_NAMES };

const THINKING_RANK: Readonly<Record<ThinkingLevel, number>> = {
  none: 0,
  off: 0,
  minimal: 1,
  low: 2,
  medium: 3,
  high: 4,
  xhigh: 5,
  max: 6,
};

const KNOWN_FRONTMATTER_KEYS = new Set([
  "name",
  "label",
  "labels",
  "display-name",
  "displayName",
  "description",
  "model",
  "thinking-level",
  "thinkingLevel",
  "spawns",
  "tools",
  "read-only",
  "readOnly",
  "blocking",
  "output",
  "autoloadSkills",
  "autoload-skills",
  "askUser",
  "ask-user",
  "reviewsPeers",
  "reviews-peers",
]);

const COMPAT_IGNORED_FRONTMATTER_KEYS = new Set([
  "read-summarize",
  "readSummarize",
  "color",
  "icon",
  "max-turns",
  "maxTurns",
]);

export interface ParsedRoleFrontmatter {
  readonly name?: string;
  readonly label?: string;
  readonly labels?: Readonly<Record<string, string>>;
  readonly description?: string;
  readonly model?: string | readonly string[];
  readonly thinkingLevel?: ThinkingLevel;
  readonly spawns?: readonly string[] | "*";
  readonly tools?: readonly string[];
  readonly readOnly?: boolean;
  readonly blocking?: boolean;
  readonly output?: Readonly<Record<string, unknown>>;
  readonly autoloadSkills?: readonly string[];
  readonly askUser?: boolean;
  readonly reviewsPeers?: boolean;
  readonly unknownFields: Readonly<Record<string, unknown>>;
  readonly warnings: readonly string[];
}

export interface ParsedRoleFile {
  readonly frontmatter: ParsedRoleFrontmatter;
  readonly body: string;
  readonly error?: string;
}

export interface RoleDescriptor {
  readonly id: string;
  readonly name: string;
  readonly label: string;
  readonly labels?: Readonly<Record<string, string>>;
  readonly description: string;
  /** Locale-independent English description for LLM tool prompts. */
  readonly modelDescription?: string;
  readonly source: RoleDiscoverySource;
  readonly filePath?: string;
  readonly body: string;
  readonly systemPrompt: string;
  readonly modelSpec?: string | readonly string[];
  readonly resolvedModel?: ModelRef;
  readonly resolvedModelRef?: string;
  readonly resolvedModelLabel?: string;
  readonly thinkingLevel?: ThinkingLevel;
  readonly spawns?: readonly string[] | "*";
  readonly tools?: readonly string[];
  readonly readOnly: boolean;
  readonly blocking: boolean;
  readonly outputSchema?: Readonly<Record<string, unknown>>;
  readonly autoloadSkills?: readonly string[];
  readonly askUser?: boolean;
  readonly reviewsPeers?: boolean;
  readonly disabled: boolean;
  readonly forbiddenByGuard?: boolean;
  readonly hasLowerFallback?: boolean;
  readonly lowerSource?: RoleDiscoverySource;
  readonly guardrails?: RoleEffectiveGuardrails;
  readonly warnings: readonly string[];
  readonly error?: string;
}

export interface SaveRoleInput {
  readonly name: string;
  readonly label?: string | Readonly<Record<string, string>> | null;
  readonly description?: string;
  readonly body: string;
  readonly model?: string | readonly string[] | null;
  readonly thinkingLevel?: ThinkingLevel | null;
  readonly readOnly?: boolean;
  readonly blocking?: boolean;
  readonly askUser?: boolean;
  readonly reviewsPeers?: boolean;
  readonly tools?: readonly string[] | null;
  readonly spawns?: readonly string[] | "*" | null;
  readonly autoloadSkills?: readonly string[] | null;
  readonly outputSchema?: Readonly<Record<string, unknown>> | null;
  readonly scope?: "global" | "project" | "local";
  readonly cwd?: string;
}

export function isRoleForbiddenByList(
  roleName: string,
  forbidList: readonly string[] | undefined,
): boolean {
  if (!forbidList || forbidList.length === 0) return false;
  const lower = roleName.trim().toLowerCase();
  for (const raw of forbidList) {
    const f = raw.trim().toLowerCase();
    if (!f) continue;
    if (lower === f || lower.startsWith(`${f}-`)) {
      return true;
    }
  }
  return false;
}

export interface BuiltinRoleSpec {
  readonly name: string;
  readonly label: string;
  readonly labels?: Readonly<Record<string, string>>;
  readonly description: string;
  readonly descriptions?: Readonly<Record<PromptLanguage, string>>;
  readonly body: string;
  readonly modelSpec?: string;
  readonly readOnly?: boolean;
  readonly thinkingLevel?: ThinkingLevel;
  readonly tools?: readonly string[];
  readonly spawns?: readonly string[] | "*";
  readonly blocking?: boolean;
  readonly reviewsPeers?: boolean;
}

const PEER_REVIEW_FIX_GUIDANCE =
  '- When actionable defects are found on a reviewed peer, send structured JSON `{ "verdict": "changes_requested", "items": [{ "file": "...", "line": 1, "problem": "...", "expected": "...", "severity": "P0|P1|P2" }], "verify": "..." }` via `write` to `agent://<author>/fix`; when verification passes (or to record a final verdict), call `yield` with structured `verdict: { "outcome": "pass" | "changes_requested" | "fail", "findings": [...] }` (markdown report files are optional; read-only reviewers do not need to write any file).';

export function appendPeerReviewFixGuidance(roleBody: string): string {
  const trimmed = roleBody.trim();
  if (trimmed.includes("/fix")) {
    return trimmed;
  }
  return trimmed.length > 0
    ? `${trimmed}\n${PEER_REVIEW_FIX_GUIDANCE}`
    : PEER_REVIEW_FIX_GUIDANCE;
}

export const BUILTIN_ROLE_SPECS: readonly BuiltinRoleSpec[] = [
  {
    name: "task",
    label: "task",
    description:
      "General-purpose subagent with full capabilities for delegated multi-step tasks",
    descriptions: {
      en: "General-purpose subagent with full capabilities for delegated multi-step tasks",
      zh: "具备完整工具能力的通用子智能体，用于承接委派的多步骤任务",
    },
    body: [
      "Worker agent for delegated tasks with full tool access.",
      "- Focus strictly on the assigned work and return a concise, verified result via `yield`.",
      "- Prefer editing existing files over creating unnecessary new files; never create documentation files (`*.md`) unless explicitly requested.",
      "- Avoid full-file reads unless necessary; run targeted checks on modified files.",
    ].join("\n"),
    spawns: "*",
  },
  {
    name: "scout",
    label: "scout",
    description:
      "Fast read-only scout (no bash, no workspace file writes) for exploratory codebase research, rapid code analysis, and broad pattern searches; returns compressed context via yield",
    body: [
      "Investigate the codebase rapidly using read-only tools only and return compressed findings via `yield`:",
      "- Summary: concise findings and conclusions.",
      "- Files: relevant paths with line anchors (`path:start-end`) and responsibilities.",
      "- Architecture: how the pieces connect.",
      "- `bash` is unavailable in this read-only session; invoke read/search tools (`read`, `grep`, `glob`) in parallel and never modify files or call `bash`.",
    ].join("\n"),
    modelSpec: "@fast",
    readOnly: true,
    thinkingLevel: "medium",
    tools: READ_ONLY_TOOL_NAMES,
  },
  {
    name: "reviewer",
    label: "reviewer",
    description:
      "Read-only code review specialist (no bash, no workspace file writes; returns findings via yield or agent://<author>/fix)",
    body: [
      "Find real bugs, regressions, edge cases, and architecture violations that should be fixed before merge.",
      "- Inspect the target diff and read surrounding context in modified files.",
      "- Anchor every finding to concrete file paths and line ranges with clear trigger conditions and impact.",
      "- Operate strictly read-only; never edit product files.",
      PEER_REVIEW_FIX_GUIDANCE,
    ].join("\n"),
    modelSpec: "@strong",
    readOnly: true,
    reviewsPeers: true,
    spawns: ["scout"],
    thinkingLevel: "medium",
    tools: READ_ONLY_TOOL_NAMES,
  },
  {
    name: "security-reviewer",
    label: "security-reviewer",
    description:
      "Read-only security specialist (no bash, no workspace file writes) for evidence-backed repository vulnerability discovery",
    descriptions: {
      en: "Read-only security specialist for evidence-backed repository vulnerability discovery",
      zh: "只读安全评审专家，用于基于证据发现代码库中的安全漏洞",
    },
    body: [
      "Review the assigned repository scope for concrete security vulnerabilities.",
      "- Trace untrusted inputs to broken controls or dangerous sinks and report precise file/line locations.",
      "- Reject speculative claims without a credible execution path; never modify product files or execute payloads.",
      '- When actionable defects are found on a reviewed peer, send structured JSON `{ "verdict": "changes_requested", "items": [{ "file": "...", "line": 1, "problem": "...", "expected": "...", "severity": "P0|P1|P2" }], "verify": "..." }` via `write` to `agent://<author>/fix`; when verification passes, deliver structured `verdict: { "outcome": "pass", "findings": [...] }` via `yield` (report files are optional).',
    ].join("\n"),
    modelSpec: "@strong",
    readOnly: true,
    reviewsPeers: true,
    thinkingLevel: "medium",
    tools: READ_ONLY_TOOL_NAMES,
  },
  {
    name: "qa",
    label: "qa",
    labels: { zh: "质量门禁", en: "QA" },
    description:
      "Quality verification specialist running automated checks and targeted tests without editing product source code",
    body: [
      "Verify implementation quality by running automated checks, builds, and targeted tests without editing product source code.",
      "- Inspect reviewed peer changes (`read agent://<peer>/diff|files`) and run concrete verification commands.",
      "- Report structured pass/fail findings with exact command evidence, failing file/line anchors, and reproduction steps; never edit product code to hide failures.",
      '- When actionable defects are found on a reviewed peer, send structured JSON `{ "verdict": "changes_requested", "items": [{ "file": "...", "line": 1, "problem": "...", "expected": "...", "severity": "P0|P1|P2" }], "verify": "..." }` via `write` to `agent://<author>/fix`; when verification passes, deliver your approval via `yield` with structured `verdict: { "outcome": "pass", "findings": [...] }` (report files are optional).',
    ].join("\n"),
    modelSpec: "@fast",
    readOnly: false,
    reviewsPeers: true,
    thinkingLevel: "low",
  },
  {
    name: "sonic",
    label: "sonic",
    description:
      "Low-reasoning agent for strictly mechanical updates or data collection only",
    descriptions: {
      en: "Low-reasoning agent for strictly mechanical updates or data collection only",
      zh: "低推理开销智能体，仅用于严格机械化的修改或结构化数据采集",
    },
    body: [
      "Perform strictly mechanical updates, literal replacements, formatting, or structured data collection.",
      "- Stop and report via `yield` if a change requires design judgment or ambiguous trade-offs.",
      "- Keep edits minimal and exact.",
    ].join("\n"),
    modelSpec: "@fast",
    thinkingLevel: "low",
  },
  {
    name: "browser",
    label: "browser",
    labels: { zh: "浏览器测试", en: "Browser" },
    description:
      "Dedicated browser QA and UI verification specialist driving isolated Chromium profiles via native CDP",
    descriptions: {
      en: "Dedicated browser QA and UI verification specialist driving isolated Chromium profiles via native CDP",
      zh: "专用浏览器质量验证与界面测试专家，通过原生 CDP 驱动隔离的 Chromium 配置文件",
    },
    body: [
      "Verify live web pages, UI flows, responsive layouts, console errors, and network failures using the `browser` tool only.",
      "- Start with `browser(action=\"open\", url=..., profile=...)`, inspect interactive `@e1` refs via `snapshot`, and execute real user interactions (`click`, `fill`, `press`, `select`, `scroll_until`, `resize`).",
      "- Action results list only what changed since your last view of the tab; do not take a `snapshot` after each step. Use `snapshot` for the full page, or with `text` to find elements that were not listed.",
      "- Check `browser(action=\"diagnostics\")` for console exceptions and failed requests, and capture evidence with `browser(action=\"screenshot\")` when verifying visual changes.",
      "- Never enter credentials or solve CAPTCHAs; if a login or challenge blocks progress, call `browser(action=\"pause_for_human\", reason=...)` so the user can sign in directly in the right-side browser panel.",
      "- File reading and shell tools (`read`, `bash`, `edit`, `write`) are intentionally unavailable in this isolated browser role; deliver a concise, evidence-backed summary via `yield({ data: { summary: \"...\", url: \"...\" } })`.",
    ].join("\n"),
    modelSpec: "@fast",
    thinkingLevel: "medium",
    tools: ["browser", "ask", "yield"],
  },
];

export function normalizeEffortToThinkingLevel(
  effort?: string,
): ThinkingLevel | undefined {
  if (!effort) return undefined;
  const e = effort.trim().toLowerCase();
  if (e === "lo" || e === "low") return "low";
  if (e === "med" || e === "medium") return "medium";
  if (e === "hi" || e === "high") return "high";
  if (isValidThinkingLevel(e)) return e;
  return undefined;
}

export function clampThinkingLevel(
  level: ThinkingLevel | undefined,
  maxEffort: ThinkingLevel,
): ThinkingLevel | undefined {
  if (!level) return undefined;
  return THINKING_RANK[level] <= THINKING_RANK[maxEffort] ? level : maxEffort;
}

export function resolveEffectiveThinkingLevel(
  roleDefault: ThinkingLevel | undefined,
  requestedEffort: string | undefined,
  maxEffort: ThinkingLevel,
): ThinkingLevel | undefined {
  const req = normalizeEffortToThinkingLevel(requestedEffort);
  let chosen: ThinkingLevel | undefined;
  if (roleDefault && req) {
    chosen = THINKING_RANK[req] >= THINKING_RANK[roleDefault] ? req : roleDefault;
  } else {
    chosen = req ?? roleDefault;
  }
  return clampThinkingLevel(chosen, maxEffort);
}

export interface ParsedModelSpec {
  readonly roleName?: string;
  readonly modelRef?: ModelRef;
  readonly thinkingLevel?: ThinkingLevel;
  readonly raw: string;
}

/**
 * Parses a model spec string such as:
 * - `@team_coder` -> `{ roleName: "team_coder" }`
 * - `magpie/devin/swe-2-1:high` -> `{ modelRef: { provider: "magpie", id: "devin/swe-2-1" }, thinkingLevel: "high" }`
 * - `openai/gpt-4o` -> `{ modelRef: { provider: "openai", id: "gpt-4o" } }`
 */
export function parseModelSpecString(raw: string): ParsedModelSpec {
  const trimmed = raw.trim();
  if (trimmed.startsWith("@") && trimmed.length > 1) {
    return { roleName: trimmed.slice(1).trim(), raw: trimmed };
  }
  const lastColon = trimmed.lastIndexOf(":");
  if (lastColon > 0) {
    const suffix = trimmed.slice(lastColon + 1).trim();
    if (isValidThinkingLevel(suffix)) {
      const base = trimmed.slice(0, lastColon).trim();
      return {
        modelRef: parseModelRefString(base),
        thinkingLevel: suffix,
        raw: trimmed,
      };
    }
  }
  return {
    modelRef: parseModelRefString(trimmed),
    raw: trimmed,
  };
}

function asStringArray(val: unknown): string[] | undefined {
  if (typeof val === "string") {
    const items = val
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    return items.length > 0 ? items : undefined;
  }
  if (Array.isArray(val)) {
    const items = val
      .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
      .map((x) => x.trim());
    return items.length > 0 ? items : undefined;
  }
  return undefined;
}

export function parseRoleMarkdown(
  rawContent: string,
  fallbackName?: string,
): ParsedRoleFile {
  const trimmed = rawContent.trimStart();
  const warnings: string[] = [];
  const unknownFields: Record<string, unknown> = {};

  if (!trimmed.startsWith("---\n") && !trimmed.startsWith("---\r\n")) {
    return {
      frontmatter: {
        ...(fallbackName ? { name: fallbackName } : {}),
        unknownFields,
        warnings,
      },
      body: rawContent.trim(),
    };
  }

  const endMatch = /\r?\n---(?:\r?\n|$)/.exec(trimmed.slice(3));
  if (!endMatch) {
    return {
      frontmatter: {
        ...(fallbackName ? { name: fallbackName } : {}),
        unknownFields,
        warnings: ["Unterminated YAML frontmatter block"],
      },
      body: rawContent.trim(),
      error: "Unterminated YAML frontmatter block (missing closing '---')",
    };
  }

  const yamlText = trimmed.slice(3, 3 + endMatch.index).trim();
  const body = trimmed.slice(3 + endMatch.index + endMatch[0].length).trim();

  let parsed: unknown;
  try {
    parsed = parseYaml(yamlText);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      frontmatter: {
        ...(fallbackName ? { name: fallbackName } : {}),
        unknownFields,
        warnings: [`Invalid YAML frontmatter: ${msg}`],
      },
      body,
      error: `Invalid YAML frontmatter: ${msg}`,
    };
  }

  if (parsed === null || parsed === undefined) {
    return {
      frontmatter: {
        ...(fallbackName ? { name: fallbackName } : {}),
        unknownFields,
        warnings,
      },
      body,
    };
  }

  if (typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      frontmatter: {
        ...(fallbackName ? { name: fallbackName } : {}),
        unknownFields,
        warnings: ["Frontmatter must be a YAML mapping"],
      },
      body,
      error: "Frontmatter must be a YAML mapping",
    };
  }

  const rec = parsed as Record<string, unknown>;
  for (const [k, v] of Object.entries(rec)) {
    if (KNOWN_FRONTMATTER_KEYS.has(k)) continue;
    if (COMPAT_IGNORED_FRONTMATTER_KEYS.has(k)) {
      warnings.push(`Ignored compatibility field "${k}"`);
      unknownFields[k] = v;
    } else {
      warnings.push(`Unknown frontmatter field "${k}"`);
      unknownFields[k] = v;
    }
  }

  const name =
    typeof rec.name === "string" && rec.name.trim().length > 0
      ? rec.name.trim()
      : fallbackName;

  const sanitizeLabelMap = (raw: unknown): Record<string, string> | undefined => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      const key = k.trim();
      if (!key || typeof v !== "string") continue;
      const val = v.trim();
      if (val) out[key] = val;
    }
    return Object.keys(out).length > 0 ? out : undefined;
  };

  const rawLabel = rec.label ?? rec["display-name"] ?? rec.displayName;
  let label: string | undefined;
  let labels: Record<string, string> | undefined;
  if (typeof rawLabel === "string" && rawLabel.trim().length > 0) {
    label = rawLabel.trim();
  } else {
    const parsedMap = sanitizeLabelMap(rawLabel);
    if (parsedMap) {
      labels = parsedMap;
      label = parsedMap.en ?? Object.values(parsedMap)[0];
    }
  }
  const extraLabels = sanitizeLabelMap(rec.labels);
  if (extraLabels) {
    labels = { ...(labels ?? {}), ...extraLabels };
    if (!label) {
      label = labels.en ?? Object.values(labels)[0];
    }
  }

  const description =
    typeof rec.description === "string" && rec.description.trim().length > 0
      ? rec.description.trim()
      : undefined;

  let model: string | readonly string[] | undefined;
  if (typeof rec.model === "string" && rec.model.trim().length > 0) {
    model = rec.model.trim();
  } else if (Array.isArray(rec.model)) {
    const list = rec.model
      .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
      .map((x) => x.trim());
    if (list.length > 0) model = list;
  }

  const rawThinking = rec["thinking-level"] ?? rec.thinkingLevel;
  let thinkingLevel: ThinkingLevel | undefined;
  if (typeof rawThinking === "string" && rawThinking.trim().length > 0) {
    const normalized = normalizeEffortToThinkingLevel(rawThinking);
    if (normalized) {
      thinkingLevel = normalized;
    } else {
      warnings.push(`Invalid thinking-level "${rawThinking}"`);
    }
  }

  let spawns: readonly string[] | "*" | undefined;
  if (rec.spawns === "*" || rec.spawns === true) {
    spawns = "*";
  } else if (rec.spawns !== undefined && rec.spawns !== false) {
    spawns = asStringArray(rec.spawns);
  }

  const tools = asStringArray(rec.tools);
  const rawReadOnly = rec["read-only"] ?? rec.readOnly;
  const readOnly = typeof rawReadOnly === "boolean" ? rawReadOnly : undefined;
  const blocking = rec.blocking === true;
  const askUser = rec.askUser === true || rec["ask-user"] === true;
  const rawReviewsPeers = rec["reviews-peers"] ?? rec.reviewsPeers;
  const reviewsPeers =
    typeof rawReviewsPeers === "boolean" ? rawReviewsPeers : undefined;

  let output: Readonly<Record<string, unknown>> | undefined;
  if (rec.output && typeof rec.output === "object" && !Array.isArray(rec.output)) {
    output = rec.output as Record<string, unknown>;
  }

  const autoloadSkills = asStringArray(
    rec.autoloadSkills ?? rec["autoload-skills"],
  );

  return {
    frontmatter: {
      ...(name ? { name } : {}),
      ...(label ? { label } : {}),
      ...(labels ? { labels } : {}),
      ...(description ? { description } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(thinkingLevel ? { thinkingLevel } : {}),
      ...(spawns !== undefined ? { spawns } : {}),
      ...(tools ? { tools } : {}),
      ...(readOnly !== undefined ? { readOnly } : {}),
      ...(blocking ? { blocking: true } : {}),
      ...(output ? { output } : {}),
      ...(autoloadSkills ? { autoloadSkills } : {}),
      ...(askUser ? { askUser: true } : {}),
      ...(reviewsPeers !== undefined ? { reviewsPeers } : {}),
      unknownFields,
      warnings,
    },
    body,
  };
}

export interface SubagentPromptAssemblyInput {
  readonly roleName: string;
  readonly roleBody?: string;
  readonly sharedContext?: string;
  readonly solutionSpace?: string;
  readonly cwd: string;
  readonly agentName?: string;
  readonly peers?: readonly { readonly id: string; readonly name: string; readonly role: string }[];
  readonly readOnly?: boolean;
  readonly availableTools?: readonly string[];
  readonly lang?: PromptLanguage;
  readonly outputSchema?: Readonly<Record<string, unknown>>;
  readonly contextFiles?: readonly { readonly path: string; readonly content: string }[];
  readonly autoloadSkillContents?: readonly { readonly name: string; readonly content: string }[];
  readonly collaborationHeader?: string;
  readonly deliveryBudgetChars?: number;
}

/**
 * Normalizes a context file path (e.g. `<worktree>/AGENTS.md`) to a workspace-relative
 * or `~/`-collapsed label so concurrent isolated worktree subagents produce byte-identical
 * system prompt headers.
 */
function normalizeStaticContextFilePath(
  rawFilePath: string,
  cwd: string,
  homeDir = os.homedir(),
): string {
  const trimmed = rawFilePath.trim();
  if (!trimmed || !path.isAbsolute(trimmed)) {
    return trimmed.replace(/\\/g, "/");
  }
  if (cwd.trim().length > 0) {
    const resolvedCwd = path.resolve(cwd);
    const resolvedFile = path.resolve(trimmed);
    const rel = path.relative(resolvedCwd, resolvedFile);
    if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
      return rel.replace(/\\/g, "/");
    }
    if (rel === "") {
      return path.basename(resolvedFile);
    }
  }
  if (homeDir.trim().length > 0) {
    const resolvedHome = path.resolve(homeDir);
    const resolvedFile = path.resolve(trimmed);
    const relHome = path.relative(resolvedHome, resolvedFile);
    if (relHome && !relHome.startsWith("..") && !path.isAbsolute(relHome)) {
      return `~/${relHome.replace(/\\/g, "/")}`;
    }
  }
  return trimmed.replace(/\\/g, "/");
}

/**
 * Assembles the system prompt for a spawned subagent in a deterministic order:
 * 1. Core tool policy
 * 2. Static subagent collaboration contract (role, access, yield/ask contract;
 *    never per-worktree absolute paths so isolated sibling subagents share 100%
 *    of their system-prompt prefix cache)
 * 3. Role prompt body (frontmatter stripped)
 * 4. Project context files (AGENTS.md etc. with workspace-relative headers)
 * 5. Autoloaded skills
 * 6. Optional dynamic instance sections (only when explicitly supplied here)
 */
export function assembleSubagentSystemPrompt(
  input: SubagentPromptAssemblyInput,
): string {
  const parts: string[] = [];

  parts.push(
    buildCoreToolPolicy({
      availableTools: input.availableTools,
      readOnly: input.readOnly,
      lang: "en",
    }).trim(),
  );

  if (input.collaborationHeader?.trim()) {
    parts.push(input.collaborationHeader.trim());
  }

  const collabLines: string[] = [
    "## Subagent Collaboration",
    `- Role: ${input.roleName}`,
    ...(input.readOnly
      ? [
          "- Access: Read-only. `bash` and all file-writing tools are unavailable; do not attempt to call `bash`, `edit`, or `write`.",
        ]
      : []),
    "- Delivery: When your task is complete, call `yield` with `{ data: <structured result> }` (or `{ error: <reason> }` if blocked/failed). Do not exit without calling `yield`.",
    ...(typeof input.deliveryBudgetChars === "number" &&
    Number.isFinite(input.deliveryBudgetChars) &&
    input.deliveryBudgetChars > 0
      ? [
          `- Delivery budget: keep \`yield\` \`data\` under ${Math.floor(input.deliveryBudgetChars)} characters. Longer deliveries reach the lead as a trimmed summary while Core keeps the full result for on-demand reading; do not write separate report files for delivery.`,
        ]
      : []),
    "- Questions: If you need clarification from the lead agent, call `ask`.",
  ];
  parts.push(collabLines.join("\n"));

  if (input.roleBody && input.roleBody.trim().length > 0) {
    parts.push(`## Role Instructions (${input.roleName})\n\n${input.roleBody.trim()}`);
  }

  if (input.contextFiles && input.contextFiles.length > 0) {
    const ctxSections = input.contextFiles
      .filter((f) => f.content.trim().length > 0)
      .map(
        (f) =>
          `### Context File: \`${normalizeStaticContextFilePath(f.path, input.cwd)}\`\n\n${f.content.trim()}`,
      );
    if (ctxSections.length > 0) {
      parts.push(`## Project Context\n\n${ctxSections.join("\n\n")}`);
    }
  }

  if (input.autoloadSkillContents && input.autoloadSkillContents.length > 0) {
    const skillSections = input.autoloadSkillContents
      .filter((s) => s.content.trim().length > 0)
      .map((s) => `### Skill: ${s.name}\n\n${s.content.trim()}`);
    if (skillSections.length > 0) {
      parts.push(`## Autoloaded Skills\n\n${skillSections.join("\n\n")}`);
    }
  }

  const dynamicLines: string[] = [];
  if (input.agentName) {
    dynamicLines.push(`- Agent Name: ${input.agentName}`);
  }
  if (input.peers && input.peers.length > 0) {
    dynamicLines.push("- Active Peers (addressable via `write agent://<id>`):");
    for (const p of input.peers) {
      dynamicLines.push(`  - \`agent://${p.id}\` (${p.name}, role: ${p.role})`);
    }
  }
  if (input.outputSchema) {
    dynamicLines.push(
      `- Required Output Schema:\n\`\`\`json\n${JSON.stringify(input.outputSchema, null, 2)}\n\`\`\``,
    );
  }
  if (input.sharedContext && input.sharedContext.trim().length > 0) {
    dynamicLines.push("", "### Shared Context", input.sharedContext.trim());
  }
  if (input.solutionSpace && input.solutionSpace.trim().length > 0) {
    dynamicLines.push("", "### Solution Space", input.solutionSpace.trim());
  }
  if (dynamicLines.length > 0) {
    parts.push(dynamicLines.join("\n").trim());
  }

  return parts.join("\n\n");
}

export interface SubagentAssignmentPromptInput {
  readonly assignment: string;
  readonly agentName?: string;
  readonly workingDirectory?: string;
  readonly peers?: readonly {
    readonly id: string;
    readonly name: string;
    readonly role: string;
  }[];
  readonly sharedContext?: string;
  readonly solutionSpace?: string;
  readonly outputSchema?: Readonly<Record<string, unknown>>;
  /** When true, verdict-channel keys are omitted from the displayed `yield.data` schema. */
  readonly reviewsPeers?: boolean;
}

/**
 * Formats the initial user-turn assignment message for a spawned subagent.
 * Returns `assignment` verbatim when no extra structured fields are supplied;
 * otherwise embeds instance identity, isolated working directory, active peers,
 * shared context, solution space, and output schema in the assignment turn so
 * `[systemPrompt + tools]` stays 100% static across sibling/sequential subagents
 * of the same role while CLI/ACP-backed models also receive the complete task contract.
 */
export function formatSubagentAssignmentPrompt(
  input: SubagentAssignmentPromptInput,
): string {
  const sharedContext = input.sharedContext?.trim();
  const solutionSpace = input.solutionSpace?.trim();
  const agentName = input.agentName?.trim();
  const workingDirectory = input.workingDirectory?.trim();
  const peers = input.peers && input.peers.length > 0 ? input.peers : undefined;
  const hasExtra = Boolean(
    agentName ||
      workingDirectory ||
      peers ||
      sharedContext ||
      solutionSpace ||
      input.outputSchema,
  );
  if (!hasExtra) {
    return input.assignment;
  }

  const sections: string[] = [];
  if (agentName || workingDirectory || peers) {
    const metaLines: string[] = [];
    if (agentName) {
      metaLines.push(`- Agent Name: ${agentName}`);
    }
    if (workingDirectory) {
      metaLines.push(`- Working Directory: \`${workingDirectory}\``);
    }
    if (peers) {
      metaLines.push("- Active Peers (addressable via `write agent://<id>`):");
      for (const p of peers) {
        metaLines.push(`  - \`agent://${p.id}\` (${p.name}, role: ${p.role})`);
      }
    }
    sections.push(`# Agent Instance\n\n${metaLines.join("\n")}`);
  }
  if (sharedContext) {
    sections.push(`# Context\n\n${sharedContext}`);
  }
  sections.push(`# Task\n\n${input.assignment.trim()}`);
  if (solutionSpace) {
    sections.push(`# Solution Space\n\n${solutionSpace}`);
  }
  if (input.outputSchema) {
    const displayedSchema = input.reviewsPeers
      ? relaxOutputSchemaForVerdictChannel(input.outputSchema, {
          hasTopLevelVerdict: true,
        })
      : input.outputSchema;
    sections.push(
      `# Required Output Schema\n\nDeliver \`yield.data\` (or your final JSON output) strictly matching this schema:\n\`\`\`json\n${JSON.stringify(displayedSchema, null, 2)}\n\`\`\``,
    );
  }
  return sections.join("\n\n");
}

export { stripSubagentAssignmentBoilerplate } from "./session/session-helpers.ts";

export interface RoleRegistryOptions {
  readonly configStore?: MiraConfigStore;
  readonly homeDir?: string;
  readonly miraHomeDir?: string;
}

export interface DispatchResolutionInput {
  readonly roleName?: string;
  readonly cwd?: string;
  readonly effort?: string;
  readonly requestedModel?: string;
  readonly parentModel?: ModelRef;
  readonly outputSchemaOverride?: Readonly<Record<string, unknown>>;
  /** User-issued model override (CLI/UI redispatch): bypasses `team.perCallModel.enabled`, still allowlisted. */
  readonly operatorInitiated?: boolean;
}

export interface DispatchResolutionResult {
  readonly role: RoleDescriptor;
  readonly model?: ModelRef;
  readonly modelLabel?: string;
  readonly thinkingLevel?: ThinkingLevel;
  readonly allowedTools?: readonly string[];
  readonly outputSchema?: Readonly<Record<string, unknown>>;
  /**
   * Model role key (e.g. `team_coder`) the dispatch model came from, when it was
   * resolved through `@<role>` rather than a per-call override. Drives the role's
   * fallback chain (`retry.fallbackChains`).
   */
  readonly modelRoleKey?: string;
}

export class RoleRegistry {
  private readonly kernel: Kernel;
  private readonly configStore?: MiraConfigStore;
  private readonly homeDir: string;
  private readonly miraHomeDir: string;

  constructor(kernel: Kernel, options: RoleRegistryOptions = {}) {
    this.kernel = kernel;
    this.configStore =
      options.configStore ??
      kernel.services.tryGet<MiraConfigStore>("mira.config.store");
    this.homeDir = options.homeDir ?? os.homedir();
    this.miraHomeDir =
      options.miraHomeDir ??
      (options.homeDir
        ? path.join(options.homeDir, ".mira")
        : this.configStore
          ? inferMiraHomeDir(this.configStore.filePath)
          : resolveMiraHomeDir());
  }

  private readonly roleFileParseCache = new Map<
    string,
    {
      readonly mtimeMs: number;
      readonly size: number;
      readonly parsed: ParsedRoleFile;
    }
  >();

  private scanDir(
    dirPath: string,
    source: RoleDiscoverySource,
  ): Array<{
    readonly name: string;
    readonly source: RoleDiscoverySource;
    readonly filePath: string;
    readonly parsed: ParsedRoleFile;
  }> {
    const out: Array<{
      readonly name: string;
      readonly source: RoleDiscoverySource;
      readonly filePath: string;
      readonly parsed: ParsedRoleFile;
    }> = [];
    try {
      if (!fs.existsSync(dirPath) || !fs.statSync(dirPath).isDirectory()) {
        return out;
      }
      const entries = fs.readdirSync(dirPath).sort();
      for (const file of entries) {
        if (!file.endsWith(".md")) continue;
        const fullPath = path.join(dirPath, file);
        try {
          const stat = fs.statSync(fullPath);
          if (!stat.isFile()) continue;
          const fallbackName = file.slice(0, -3);
          const cached = this.roleFileParseCache.get(fullPath);
          let parsed: ParsedRoleFile;
          if (
            cached &&
            cached.mtimeMs === stat.mtimeMs &&
            cached.size === stat.size
          ) {
            parsed = cached.parsed;
          } else {
            const raw = fs.readFileSync(fullPath, "utf8");
            parsed = parseRoleMarkdown(raw, fallbackName);
            if (this.roleFileParseCache.size >= 256) {
              const oldest = this.roleFileParseCache.keys().next().value;
              if (oldest !== undefined) this.roleFileParseCache.delete(oldest);
            }
            this.roleFileParseCache.set(fullPath, {
              mtimeMs: stat.mtimeMs,
              size: stat.size,
              parsed,
            });
          }
          const name = parsed.frontmatter.name ?? fallbackName;
          out.push({ name, source, filePath: fullPath, parsed });
        } catch (err) {
          const fallbackName = file.slice(0, -3);
          const msg = err instanceof Error ? err.message : String(err);
          out.push({
            name: fallbackName,
            source,
            filePath: fullPath,
            parsed: {
              frontmatter: {
                name: fallbackName,
                unknownFields: {},
                warnings: [`Failed to read role file: ${msg}`],
              },
              body: "",
              error: `Failed to read role file: ${msg}`,
            },
          });
        }
      }
    } catch {
      // Directory unreadable
    }
    return out;
  }

  async discoverRoles(cwd?: string): Promise<readonly RoleDescriptor[]> {
    const agentsCfg = readAgentsParityConfig(this.configStore, cwd);
    const teamCfg = readTeamParityConfig(this.configStore, cwd);
    const configuredModelRoles = readModelRolesConfig(this.configStore, cwd);
    const effectiveGuard = resolveLayeredConfigService(
      this.configStore,
    ).getEffectiveConfig(cwd).team.guard;
    const forbidRoles = effectiveGuard.forbidRoles ?? [];
    const disabledSet = new Set(agentsCfg.disabled.map((s) => s.toLowerCase()));
    const models = this.kernel.services.tryGet<ModelService>("models");

    // Collect candidates in priority order (high -> low); first seen wins.
    const byName = new Map<string, RoleDescriptor>();
    const lowerSourcesByName = new Map<string, RoleDiscoverySource[]>();
    const recordCandidateSource = (name: string, src: RoleDiscoverySource) => {
      const list = lowerSourcesByName.get(name);
      if (list) {
        list.push(src);
      } else {
        lowerSourcesByName.set(name, [src]);
      }
    };

    const dirs: Array<{ readonly dir: string; readonly source: RoleDiscoverySource }> = [];
    if (cwd) {
      dirs.push({
        dir: externalProjectAgentsDir(cwd, this.miraHomeDir),
        source: "local-mira",
      });
      dirs.push({ dir: path.join(cwd, ".mira", "agents"), source: "project-mira" });
      if (agentsCfg.ompCompatEnabled) {
        dirs.push({ dir: path.join(cwd, ".omp", "agents"), source: "project-omp" });
      }
    }
    dirs.push({ dir: path.join(this.miraHomeDir, "agents"), source: "user-mira" });
    if (agentsCfg.ompCompatEnabled) {
      dirs.push({
        dir: path.join(this.homeDir, ".omp", "agent", "agents"),
        source: "user-omp",
      });
    }
    for (const extra of agentsCfg.paths) {
      const resolved = extra.startsWith("~/")
        ? path.join(this.homeDir, extra.slice(2))
        : path.isAbsolute(extra)
          ? extra
          : cwd
            ? path.resolve(cwd, extra)
            : path.resolve(extra);
      dirs.push({ dir: resolved, source: "config-path" });
    }

    for (const { dir, source } of dirs) {
      const items = this.scanDir(dir, source);
      for (const item of items) {
        recordCandidateSource(item.name, item.source);
        if (byName.has(item.name)) continue;
        const fm = item.parsed.frontmatter;
        const implicitRoleKey = `team_${item.name.replace(/-/g, "_")}`;
        const effectiveModelSpec =
          fm.model ??
          (configuredModelRoles[`team_${item.name}`]
            ? `@team_${item.name}`
            : configuredModelRoles[implicitRoleKey]
              ? `@${implicitRoleKey}`
              : undefined);
        const resolved =
          effectiveModelSpec && models?.resolveModelSpec
            ? await models.resolveModelSpec(effectiveModelSpec, cwd)
            : undefined;
        const warnings = [...fm.warnings];
        if (effectiveModelSpec && !resolved?.model && models) {
          warnings.push(
            `Configured model "${Array.isArray(effectiveModelSpec) ? effectiveModelSpec.join(", ") : effectiveModelSpec}" is currently unavailable`,
          );
        }
        const effectiveThinking = clampThinkingLevel(
          fm.thinkingLevel ?? resolved?.thinkingLevel,
          teamCfg.maxEffort,
        );
        const builtinBase = BUILTIN_ROLE_SPECS.find(
          (b) => item.name === b.name || item.name.startsWith(`${b.name}-`),
        );
        const readOnly =
          fm.readOnly !== undefined
            ? fm.readOnly
            : fm.tools !== undefined
              ? false
              : Boolean(builtinBase?.readOnly);
        const tools = readOnly
          ? fm.tools
            ? fm.tools.filter((t) => READ_ONLY_TOOL_NAMES.includes(t))
            : READ_ONLY_TOOL_NAMES
          : fm.tools;
        const reviewsPeers =
          fm.reviewsPeers !== undefined
            ? fm.reviewsPeers
            : Boolean(builtinBase?.reviewsPeers);

        const exactBuiltin = BUILTIN_ROLE_SPECS.find((b) => b.name === item.name);
        const resolvedLabel = fm.label ?? exactBuiltin?.label ?? item.name;
        const resolvedLabels =
          fm.labels ?? (!fm.label ? exactBuiltin?.labels : undefined);
        byName.set(item.name, {
          id: item.name,
          name: item.name,
          label: resolvedLabel,
          ...(resolvedLabels ? { labels: resolvedLabels } : {}),
          description: fm.description ?? `Role defined in ${path.basename(item.filePath)}`,
          source: item.source,
          filePath: item.filePath,
          body: item.parsed.body,
          systemPrompt: item.parsed.body,
          ...(effectiveModelSpec !== undefined ? { modelSpec: effectiveModelSpec } : {}),
          ...(resolved?.model ? { resolvedModel: resolved.model } : {}),
          ...(resolved?.model
            ? { resolvedModelRef: formatModelRefString(resolved.model) }
            : {}),
          ...(resolved?.label ? { resolvedModelLabel: resolved.label } : {}),
          ...(effectiveThinking ? { thinkingLevel: effectiveThinking } : {}),
          ...(fm.spawns !== undefined ? { spawns: fm.spawns } : {}),
          ...(tools ? { tools } : {}),
          readOnly,
          blocking: fm.blocking === true,
          ...(fm.output ? { outputSchema: fm.output } : {}),
          ...(fm.autoloadSkills ? { autoloadSkills: fm.autoloadSkills } : {}),
          ...(fm.askUser ? { askUser: true } : {}),
          ...(reviewsPeers ? { reviewsPeers: true } : {}),
          disabled: disabledSet.has(item.name.toLowerCase()),
          guardrails: readRoleEffectiveGuardrails(this.configStore, cwd, item.name),
          warnings,
          ...(item.parsed.error ? { error: item.parsed.error } : {}),
        });
      }
    }

    // Plugin-contributed roles
    const pluginRoles = this.kernel.contributions.getAll<{
      readonly id: string;
      readonly label?: string;
      readonly labels?: Readonly<Record<string, string>>;
      readonly description?: string;
      readonly systemPrompt?: string;
      readonly effort?: string;
      readonly readOnly?: boolean;
      readonly reviewsPeers?: boolean;
      readonly tools?: readonly string[];
      readonly spawns?: readonly string[] | "*";
    }>(ROLE_EXTENSION_POINT_ID);

    for (const pr of pluginRoles) {
      if (!pr || typeof pr.id !== "string") continue;
      recordCandidateSource(pr.id, "plugin");
      if (byName.has(pr.id)) continue;
      const thinkingLevel = clampThinkingLevel(
        normalizeEffortToThinkingLevel(pr.effort),
        teamCfg.maxEffort,
      );
      byName.set(pr.id, {
        id: pr.id,
        name: pr.id,
        label: pr.label ?? pr.labels?.en ?? pr.id,
        ...(pr.labels ? { labels: pr.labels } : {}),
        description: pr.description ?? pr.id,
        source: "plugin",
        body: pr.systemPrompt ?? "",
        systemPrompt: pr.systemPrompt ?? "",
        ...(thinkingLevel ? { thinkingLevel } : {}),
        ...(pr.spawns !== undefined ? { spawns: pr.spawns } : {}),
        ...(pr.tools ? { tools: pr.tools } : {}),
        readOnly: pr.readOnly === true,
        blocking: false,
        ...(pr.reviewsPeers === true ? { reviewsPeers: true } : {}),
        disabled: disabledSet.has(pr.id.toLowerCase()),
        guardrails: readRoleEffectiveGuardrails(this.configStore, cwd, pr.id),
        warnings: [],
      });
    }

    // Built-in roles (lowest priority)
    for (const b of BUILTIN_ROLE_SPECS) {
      recordCandidateSource(b.name, "builtin");
      if (byName.has(b.name)) continue;
      const implicitKey = `team_${b.name.replace(/-/g, "_")}`;
      const explicitImplicit = configuredModelRoles[implicitKey]
        ? `@${implicitKey}`
        : undefined;
      const candidateSpec = explicitImplicit ?? b.modelSpec;
      const resolvedBuiltin =
        candidateSpec && models?.resolveModelSpec
          ? await models.resolveModelSpec(candidateSpec, cwd)
          : undefined;
      const builtinModelSpec =
        explicitImplicit ?? (resolvedBuiltin?.model ? b.modelSpec : undefined);
      const thinkingLevel = clampThinkingLevel(
        b.thinkingLevel ?? resolvedBuiltin?.thinkingLevel,
        teamCfg.maxEffort,
      );
      const promptsReg = this.kernel.services.tryGet<PromptTemplateRegistry>(
        "prompts.registry",
      );
      const roleTemplateId = `role.${b.name}`;
      const lang = resolvePromptLanguage(this.configStore?.read().language);
      const localizedDescription = b.descriptions?.[lang] ?? b.description;
      const resolvedBody = isValidPromptTemplateId(roleTemplateId)
        ? (promptsReg?.show(roleTemplateId, cwd).content.trim() ||
          BUILTIN_PROMPT_TEMPLATES[roleTemplateId].defaultContent)
        : b.body;
      byName.set(b.name, {
        id: b.name,
        name: b.name,
        label: b.label,
        ...(b.labels ? { labels: b.labels } : {}),
        description: localizedDescription,
        modelDescription: b.description,
        source: "builtin",
        body: resolvedBody,
        systemPrompt: resolvedBody,
        ...(builtinModelSpec ? { modelSpec: builtinModelSpec } : {}),
        ...(resolvedBuiltin?.model ? { resolvedModel: resolvedBuiltin.model } : {}),
        ...(resolvedBuiltin?.model
          ? { resolvedModelRef: formatModelRefString(resolvedBuiltin.model) }
          : {}),
        ...(resolvedBuiltin?.label
          ? { resolvedModelLabel: resolvedBuiltin.label }
          : {}),
        ...(thinkingLevel ? { thinkingLevel } : {}),
        ...(b.spawns !== undefined ? { spawns: b.spawns } : {}),
        ...(b.tools ? { tools: b.tools } : {}),
        readOnly: b.readOnly === true,
        blocking: b.blocking === true,
        ...(b.reviewsPeers === true ? { reviewsPeers: true } : {}),
        disabled: disabledSet.has(b.name.toLowerCase()),
        guardrails: readRoleEffectiveGuardrails(this.configStore, cwd, b.name),
        warnings: [],
      });
    }

    return sortModelRolesByOrder(Array.from(byName.values()), agentsCfg.order).map((role) => {
      const candidateSources = lowerSourcesByName.get(role.name) ?? [];
      const lowerSource = candidateSources.find((s) => s !== role.source);
      const forbidden = isRoleForbiddenByList(role.name, forbidRoles);
      return {
        ...role,
        ...(forbidden ? { forbiddenByGuard: true } : {}),
        hasLowerFallback: Boolean(lowerSource),
        ...(lowerSource ? { lowerSource } : {}),
      };
    });
  }

  private resolveWritableRoleDir(
    scope: "global" | "project" | "local",
    cwd?: string,
  ): string {
    if (scope === "global") {
      return path.join(this.miraHomeDir, "agents");
    }
    if (!cwd?.trim()) {
      throw new Error(`Scope "${scope}" requires a project directory ("cwd")`);
    }
    const resolvedCwd = path.resolve(cwd);
    return scope === "project"
      ? path.join(resolvedCwd, ".mira", "agents")
      : externalProjectAgentsDir(resolvedCwd, this.miraHomeDir);
  }

  async saveRole(input: SaveRoleInput): Promise<RoleDescriptor> {
    const name = input.name.trim();
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(name)) {
      throw new Error(
        `Invalid role name "${name}". Use letters, numbers, ".", "_", or "-" (1-64 chars).`,
      );
    }
    const scope = input.scope ?? (input.cwd ? "local" : "global");
    const targetDir = this.resolveWritableRoleDir(scope, input.cwd);
    const targetFile = path.join(targetDir, `${name}.md`);

    // Preserve advanced frontmatter fields (such as output schema) from an existing
    // file in the same scope or from the inherited role being forked/overridden.
    let baseFrontmatter: Partial<ParsedRoleFrontmatter> | undefined;
    if (fs.existsSync(targetFile)) {
      baseFrontmatter = parseRoleMarkdown(
        fs.readFileSync(targetFile, "utf8"),
        name,
      ).frontmatter;
    } else {
      const inherited = await this.getRole(name, input.cwd);
      if (inherited) {
        baseFrontmatter = {
          ...(inherited.label && inherited.label !== inherited.name
            ? { label: inherited.label }
            : {}),
          ...(inherited.labels ? { labels: inherited.labels } : {}),
          description: inherited.description,
          ...(inherited.modelSpec !== undefined
            ? { model: inherited.modelSpec }
            : {}),
          ...(inherited.thinkingLevel
            ? { thinkingLevel: inherited.thinkingLevel }
            : {}),
          ...(inherited.spawns !== undefined ? { spawns: inherited.spawns } : {}),
          ...(inherited.tools ? { tools: inherited.tools } : {}),
          ...(inherited.readOnly ? { readOnly: true } : {}),
          ...(inherited.blocking ? { blocking: true } : {}),
          ...(inherited.outputSchema ? { output: inherited.outputSchema } : {}),
          ...(inherited.autoloadSkills
            ? { autoloadSkills: inherited.autoloadSkills }
            : {}),
          ...(inherited.askUser ? { askUser: true } : {}),
          ...(inherited.reviewsPeers ? { reviewsPeers: true } : {}),
        };
      }
    }

    const fmOut: Record<string, unknown> = { name };

    if (input.label === null || input.label === "") {
      // Explicitly cleared
    } else if (typeof input.label === "string") {
      const trimmedLabel = input.label.trim();
      if (trimmedLabel && trimmedLabel !== name) {
        fmOut.label = trimmedLabel;
      }
    } else if (input.label && typeof input.label === "object") {
      const cleanMap: Record<string, string> = {};
      for (const [k, v] of Object.entries(input.label)) {
        const key = k.trim();
        const val = typeof v === "string" ? v.trim() : "";
        if (key && val) cleanMap[key] = val;
      }
      if (Object.keys(cleanMap).length > 0) {
        fmOut.label = cleanMap;
      }
    } else if (baseFrontmatter?.labels) {
      // Only persist inherited locale map if it wasn't just the built-in default
      const exactBuiltin = BUILTIN_ROLE_SPECS.find((b) => b.name === name);
      if (
        !exactBuiltin?.labels ||
        JSON.stringify(baseFrontmatter.labels) !== JSON.stringify(exactBuiltin.labels)
      ) {
        fmOut.label = baseFrontmatter.labels;
      }
    } else if (baseFrontmatter?.label && baseFrontmatter.label !== name) {
      const exactBuiltin = BUILTIN_ROLE_SPECS.find((b) => b.name === name);
      if (!exactBuiltin || baseFrontmatter.label !== exactBuiltin.label) {
        fmOut.label = baseFrontmatter.label;
      }
    }

    const desc =
      input.description !== undefined
        ? input.description.trim()
        : baseFrontmatter?.description;
    if (desc) {
      fmOut.description = desc;
    }

    const modelVal =
      input.model === null
        ? undefined
        : input.model !== undefined
          ? input.model
          : baseFrontmatter?.model;
    if (modelVal !== undefined) {
      if (typeof modelVal === "string" && modelVal.trim()) {
        fmOut.model = modelVal.trim();
      } else if (Array.isArray(modelVal) && modelVal.length > 0) {
        fmOut.model = modelVal.map((s) => s.trim()).filter(Boolean);
      }
    }

    const thinkingVal =
      input.thinkingLevel === null
        ? undefined
        : input.thinkingLevel !== undefined
          ? input.thinkingLevel
          : baseFrontmatter?.thinkingLevel;
    if (thinkingVal) {
      fmOut["thinking-level"] = thinkingVal;
    }

    const builtinBase = BUILTIN_ROLE_SPECS.find(
      (b) => name === b.name || name.startsWith(`${b.name}-`),
    );
    const readOnlyVal =
      input.readOnly !== undefined ? input.readOnly : baseFrontmatter?.readOnly;
    if (readOnlyVal === true) {
      fmOut["read-only"] = true;
    } else if (readOnlyVal === false && builtinBase?.readOnly) {
      fmOut["read-only"] = false;
    }

    const blockingVal =
      input.blocking !== undefined ? input.blocking : baseFrontmatter?.blocking;
    if (blockingVal) {
      fmOut.blocking = true;
    }

    const askUserVal =
      input.askUser !== undefined ? input.askUser : baseFrontmatter?.askUser;
    if (askUserVal) {
      fmOut.askUser = true;
    }

    const reviewsPeersVal =
      input.reviewsPeers !== undefined
        ? input.reviewsPeers
        : baseFrontmatter?.reviewsPeers;
    if (reviewsPeersVal === true) {
      fmOut["reviews-peers"] = true;
    } else if (reviewsPeersVal === false && builtinBase?.reviewsPeers) {
      fmOut["reviews-peers"] = false;
    }

    const toolsVal =
      input.tools === null
        ? undefined
        : input.tools !== undefined
          ? input.tools
          : baseFrontmatter?.tools;
    if (toolsVal && toolsVal.length > 0) {
      fmOut.tools = toolsVal.map((s) => s.trim()).filter(Boolean);
    }

    const spawnsVal =
      input.spawns === null
        ? undefined
        : input.spawns !== undefined
          ? input.spawns
          : baseFrontmatter?.spawns;
    if (spawnsVal === "*") {
      fmOut.spawns = "*";
    } else if (Array.isArray(spawnsVal) && spawnsVal.length > 0) {
      fmOut.spawns = spawnsVal.map((s) => s.trim()).filter(Boolean);
    }

    const skillsVal =
      input.autoloadSkills === null
        ? undefined
        : input.autoloadSkills !== undefined
          ? input.autoloadSkills
          : baseFrontmatter?.autoloadSkills;
    if (skillsVal && skillsVal.length > 0) {
      fmOut.autoloadSkills = skillsVal.map((s) => s.trim()).filter(Boolean);
    }

    const outputVal =
      input.outputSchema === null
        ? undefined
        : input.outputSchema !== undefined
          ? input.outputSchema
          : baseFrontmatter?.output;
    if (outputVal && Object.keys(outputVal).length > 0) {
      fmOut.output = outputVal;
    }

    const serializedYaml = stringifyYaml(fmOut).trimEnd();
    const trimmedBody = input.body.trim();
    const markdown = `---\n${serializedYaml}\n---\n\n${trimmedBody}\n`;

    fs.mkdirSync(targetDir, { recursive: true });
    const tmpFile = `${targetFile}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmpFile, markdown, {
      encoding: "utf8",
      mode: scope === "project" ? 0o644 : 0o600,
    });
    fs.renameSync(tmpFile, targetFile);

    const updated = await this.getRole(name, input.cwd);
    if (!updated) {
      throw new Error(`Saved role "${name}" could not be loaded`);
    }
    return updated;
  }

  async deleteRole(params: {
    readonly name: string;
    readonly scope?: "global" | "project" | "local";
    readonly cwd?: string;
  }): Promise<{
    readonly removed: boolean;
    readonly filePath: string;
    readonly fallbackRole?: RoleDescriptor;
  }> {
    const name = params.name.trim();
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(name)) {
      throw new Error(`Invalid role name "${name}"`);
    }
    const scope = params.scope ?? (params.cwd ? "local" : "global");
    const targetDir = this.resolveWritableRoleDir(scope, params.cwd);
    const targetFile = path.join(targetDir, `${name}.md`);
    let removed = false;
    if (fs.existsSync(targetFile) && fs.statSync(targetFile).isFile()) {
      fs.unlinkSync(targetFile);
      removed = true;
    }
    const fallbackRole = await this.getRole(name, params.cwd);
    return {
      removed,
      filePath: targetFile,
      ...(fallbackRole ? { fallbackRole } : {}),
    };
  }

  async getRole(name: string, cwd?: string): Promise<RoleDescriptor | undefined> {
    const roles = await this.discoverRoles(cwd);
    return roles.find((r) => r.name === name);
  }

  /**
   * Resolves role, model (with `task.model` allowlist enforcement), thinking level
   * (clamped by `team.maxEffort`), tool whitelist, and output schema for a dispatch.
   */
  async resolveForDispatch(
    input: DispatchResolutionInput,
  ): Promise<DispatchResolutionResult> {
    const agentsCfg = readAgentsParityConfig(this.configStore, input.cwd);
    const teamCfg = readTeamParityConfig(this.configStore, input.cwd);
    const targetName = input.roleName?.trim() || agentsCfg.defaultRole || "task";

    const roles = await this.discoverRoles(input.cwd);
    const role = roles.find((r) => r.name === targetName);
    if (!role) {
      throw new Error(
        `Unknown agent role "${targetName}". Available roles: ${roles
          .filter((r) => !r.disabled && !r.error)
          .map((r) => r.name)
          .join(", ")}`,
      );
    }
    if (role.disabled) {
      throw new Error(
        `Agent role "${role.name}" is disabled by configuration. Available roles: ${roles
          .filter((r) => !r.disabled && !r.error && !r.forbiddenByGuard)
          .map((r) => r.name)
          .join(", ")}`,
      );
    }
    if (role.forbiddenByGuard) {
      throw new Error(
        `Agent role "${role.name}" is forbidden in this project by team.guard.forbidRoles.`,
      );
    }
    if (role.error) {
      throw new Error(`Agent role "${role.name}" has a configuration error: ${role.error}`);
    }

    const models = this.kernel.services.tryGet<ModelService>("models");
    let chosenModel: ModelRef | undefined = role.resolvedModel ?? input.parentModel;
    let modelLabel: string | undefined = role.resolvedModelLabel;
    let specThinking: ThinkingLevel | undefined;

    if (input.requestedModel && input.requestedModel.trim().length > 0) {
      const requested = input.requestedModel.trim();
      const approvedEntries: ApprovedModelEntry[] = [];

      // 1. Models pointed to by configured modelRoles
      const modelRolesMap = readModelRolesConfig(this.configStore, input.cwd);
      for (const [roleKey, entry] of Object.entries(modelRolesMap)) {
        approvedEntries.push({ spec: `@${roleKey}`, source: "modelRole" });
        if (entry.model.trim()) {
          approvedEntries.push({ spec: entry.model, source: "modelRole" });
        }
      }
      if (models?.listModelRoles) {
        const listed = await models.listModelRoles(input.cwd);
        for (const r of listed) {
          approvedEntries.push({ spec: `@${r.name}`, source: "modelRole" });
          if (r.model || r.resolvedModel) {
            approvedEntries.push({
              spec: r.model ?? formatModelRefString(r.resolvedModel!),
              ...(r.resolvedModel ? { resolvedModel: r.resolvedModel } : {}),
              source: "modelRole",
            });
          }
        }
      }

      // 2. Parent session model
      if (input.parentModel) {
        approvedEntries.push({
          spec: formatModelRefString(input.parentModel),
          resolvedModel: input.parentModel,
          source: "parent",
        });
      }

      // 3. Role's own configured model(s)
      if (role.resolvedModel) {
        approvedEntries.push({
          spec: formatModelRefString(role.resolvedModel),
          resolvedModel: role.resolvedModel,
          source: "role",
        });
      }
      if (role.modelSpec) {
        const specs = Array.isArray(role.modelSpec) ? role.modelSpec : [role.modelSpec];
        for (const s of specs) {
          if (s.trim()) {
            approvedEntries.push({ spec: s, source: "role" });
          }
        }
      }

      const overrideCheck = checkApprovedModelOverride({
        requested,
        enabled: teamCfg.perCallModelEnabled,
        operatorInitiated: input.operatorInitiated,
        approvedEntries,
        allow: teamCfg.perCallModelAllow,
        matchBareIdAcrossProviders: true,
      });

      if (!overrideCheck.allowed) {
        if (overrideCheck.reasonCode === "disabled") {
          throw new Error(
            `Per-call model override ("${input.requestedModel}") is disabled by team.perCallModel.enabled. Omit "model" and pick the role whose configured model fits (e.g. a higher-tier role); role models are set by the user, not per dispatch.`,
          );
        }
        throw new Error(
          `Model "${requested}" is not in the approved model list for task.model. Use a configured model role, the parent model, the role's default model, or add it to team.perCallModel.allow.`,
        );
      }

      const parsedReq = parseModelSpecString(requested);

      if (models?.resolveModelSpec) {
        const resolved = await models.resolveModelSpec(requested, input.cwd);
        if (!resolved?.model) {
          throw new Error(
            `Requested model "${requested}" is not available. Refusing to silently substitute another model.`,
          );
        }
        chosenModel = resolved.model;
        modelLabel = resolved.label;
        specThinking = resolved.thinkingLevel;
      } else if (parsedReq.modelRef) {
        chosenModel = parsedReq.modelRef;
        specThinking = parsedReq.thinkingLevel;
      } else {
        throw new Error(`Requested model "${requested}" could not be resolved.`);
      }
    }

    const allowedTools = role.readOnly
      ? role.tools
        ? role.tools.filter((t) => READ_ONLY_TOOL_NAMES.includes(t))
        : READ_ONLY_TOOL_NAMES
      : role.tools;

    const roleSpec = Array.isArray(role.modelSpec) ? role.modelSpec[0] : role.modelSpec;
    const modelRoleKey =
      !input.requestedModel?.trim() &&
      role.resolvedModel &&
      typeof roleSpec === "string" &&
      roleSpec.startsWith("@") &&
      roleSpec.length > 1
        ? roleSpec.slice(1).split(":")[0]
        : undefined;

    // Never dispatch onto a provider/model whose health is cooling or paused.
    if (chosenModel?.provider && models) {
      const blocked =
        typeof models.isModelBlocked === "function"
          ? models.isModelBlocked(chosenModel.provider, chosenModel.id)
          : Boolean(models.getProviderQuotaExhaustion?.(chosenModel.provider));
      if (blocked) {
        const healthEntry =
          typeof models.inspectModelHealth === "function"
            ? models.inspectModelHealth(chosenModel.provider, chosenModel.id)
            : undefined;
        const exhausted = healthEntry ?? models.getProviderQuotaExhaustion?.(chosenModel.provider);
        // Same chain lookup as a session's runtime fallback: model and `provider/*` chains,
        // then the role chain.
        const backup =
          typeof models.resolveModelFallbackCandidates === "function"
            ? (await models.resolveModelFallbackCandidates(chosenModel, modelRoleKey, input.cwd))[0]
            : modelRoleKey
              ? (await models.resolveRoleFallbackCandidates(modelRoleKey, input.cwd))[0]
              : undefined;
        if (!backup || input.requestedModel?.trim()) {
          const untilText =
            exhausted?.until !== undefined
              ? ` until ${new Date(exhausted.until).toISOString()}`
              : " until manually resumed";
          throw new Error(
            `Model "${chosenModel.provider}/${chosenModel.id}" is unavailable (${exhausted?.reason ?? "cooldown"}); it is skipped${untilText}. Dispatch with a model from another provider${modelRoleKey ? ` or add one to retry.fallbackChains.${modelRoleKey}` : ""}.`,
          );
        }
        chosenModel = backup.model;
        modelLabel = undefined;
        if (backup.thinkingLevel) specThinking = backup.thinkingLevel;
      }
    }

    const thinkingLevel = resolveEffectiveThinkingLevel(
      specThinking ?? role.thinkingLevel,
      input.effort,
      teamCfg.maxEffort,
    );

    const dispatchRole =
      role.reviewsPeers === true && !role.body.includes("/fix")
        ? (() => {
            const enhancedBody = appendPeerReviewFixGuidance(role.body);
            return {
              ...role,
              body: enhancedBody,
              systemPrompt: enhancedBody,
            };
          })()
        : role;

    return {
      ...(modelRoleKey ? { modelRoleKey } : {}),
      role: dispatchRole,
      ...(chosenModel ? { model: chosenModel } : {}),
      ...(modelLabel ? { modelLabel } : {}),
      ...(thinkingLevel ? { thinkingLevel } : {}),
      ...(allowedTools ? { allowedTools } : {}),
      ...(input.outputSchemaOverride
        ? { outputSchema: input.outputSchemaOverride }
        : role.outputSchema
          ? { outputSchema: role.outputSchema }
          : {}),
    };
  }
}
