import type { TFunction } from "i18next";
import { i18n } from "../i18n/index.ts";

/**
 * Only the 5 built-in roles shipped with Mira have static i18n fallbacks when
 * Core role metadata (`team.roles`) has not loaded yet. All custom, project,
 * and plugin roles provide their own `label` / `labels` via frontmatter or
 * extension metadata — never hardcoded here.
 */
export const BUILTIN_ROLE_IDS: ReadonlySet<string> = new Set([
  "task",
  "scout",
  "reviewer",
  "security-reviewer",
  "sonic",
]);

export interface RoleDisplayMeta {
  readonly name: string;
  readonly label?: string;
  readonly labels?: Readonly<Record<string, string>>;
}

export type RoleLabelLookup = Readonly<
  Record<string, string | RoleDisplayMeta>
>;

/**
 * Picks the best localized string from a `{ [locale]: text }` map for the
 * active UI language (e.g. `zh-CN`, `en`).
 */
export function pickLocalizedRoleMapLabel(
  labels: Readonly<Record<string, string>> | undefined,
  locale?: string,
): string | undefined {
  if (!labels) return undefined;
  const entries = Object.entries(labels)
    .map(([k, v]) => [k.trim(), typeof v === "string" ? v.trim() : ""] as const)
    .filter(([k, v]) => k.length > 0 && v.length > 0);
  if (entries.length === 0) return undefined;

  const target = (locale ?? i18n.language ?? "en").trim().toLowerCase();
  if (target) {
    // 1. Exact locale match (e.g. "zh-cn" === "zh-cn")
    for (const [k, v] of entries) {
      if (k.toLowerCase() === target) return v;
    }
    // 2. Primary language prefix match (e.g. "zh" matches "zh-CN", "en-US" matches "en")
    const primary = target.split("-")[0];
    if (primary) {
      for (const [k, v] of entries) {
        const keyPrimary = k.toLowerCase().split("-")[0];
        if (keyPrimary === primary) return v;
      }
    }
  }

  // 3. Fallback to English or first available entry
  for (const [k, v] of entries) {
    if (k.toLowerCase() === "en" || k.toLowerCase().startsWith("en-")) return v;
  }
  return entries[0]?.[1];
}

/**
 * Resolves the localized human-readable display name for a team agent role.
 *
 * Priority:
 * 1. Localized `labels[locale]` map from the role's metadata (frontmatter, plugin, or built-in).
 * 2. Explicit non-raw `label` from the role's metadata or lookup table.
 * 3. Built-in i18n fallback for the 5 built-in roles when metadata hasn't loaded yet.
 * 4. Raw role ID (`name`).
 */
export function getLocalizedRoleLabel(
  roleOrName: string | RoleDisplayMeta,
  t: TFunction,
  lookup?: RoleLabelLookup,
  locale?: string,
): string {
  const activeLocale = locale ?? i18n.language;
  const roleName =
    typeof roleOrName === "string" ? roleOrName.trim() : roleOrName.name.trim();
  if (!roleName) return "";

  const directMeta = typeof roleOrName === "string" ? undefined : roleOrName;
  const lookupEntry = lookup?.[roleName];
  const lookupMeta =
    lookupEntry && typeof lookupEntry === "object" ? lookupEntry : undefined;
  const lookupString =
    typeof lookupEntry === "string" ? lookupEntry.trim() : undefined;

  // 1. Localized map on role or store metadata
  const mapHit =
    pickLocalizedRoleMapLabel(directMeta?.labels, activeLocale) ??
    pickLocalizedRoleMapLabel(lookupMeta?.labels, activeLocale);
  if (mapHit) return mapHit;

  // 2. Explicit non-raw label on role or store metadata
  const directLabel = directMeta?.label?.trim();
  if (directLabel && directLabel.toLowerCase() !== roleName.toLowerCase()) {
    return directLabel;
  }
  const metaLabel = lookupMeta?.label?.trim();
  if (metaLabel && metaLabel.toLowerCase() !== roleName.toLowerCase()) {
    return metaLabel;
  }
  if (lookupString && lookupString.toLowerCase() !== roleName.toLowerCase()) {
    return lookupString;
  }

  // 3. Built-in fallback when Core role metadata hasn't loaded yet
  const key = roleName.toLowerCase();
  if (BUILTIN_ROLE_IDS.has(key)) {
    const i18nKey = `settings.teamView.builtinRoleLabels.${key}`;
    const translated = t(i18nKey, { defaultValue: "" });
    if (translated && translated !== i18nKey) {
      return translated;
    }
  }

  return roleName;
}

const HAN_CHAR_RE = /\p{Script=Han}/gu;
const ONLY_HAN_RE = /^\p{Script=Han}+$/u;
const ASCII_ROLE_PREFIX_RE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const PREFIX_SEP_RE = /^([^\s\-－—–]+?)\s*[-－—–]\s*(.+)$/u;

function countHanChars(text: string): number {
  return text.match(HAN_CHAR_RE)?.length ?? 0;
}

/**
 * Strips a leading `<role>-` prefix from an agent task name when `roleLabel`
 * is already rendered alongside it (e.g. `编码-Core静态路由` -> `Core静态路由`
 * next to `编码·复杂`, or `评审-退款入账` -> `退款入账` next to `代码评审`),
 * while leaving unrelated hyphenated titles (`UTF-8修复`, `quick-check`) intact.
 */
export function stripRedundantRolePrefix(
  name: string,
  roleLabel?: string,
): string {
  const trimmedName = name.trim();
  const trimmedRole = roleLabel?.trim() ?? "";
  if (!trimmedName || !trimmedRole) return name;

  const match = PREFIX_SEP_RE.exec(trimmedName);
  if (!match) return name;

  const rawPrefix = match[1]?.trim() ?? "";
  const rest = match[2]?.trim() ?? "";
  if (!rawPrefix || !rest) return name;

  const p = rawPrefix.toLowerCase();
  const rl = trimmedRole.toLowerCase();
  const rlPrimary = rl.split(/[·・/]/u)[0]?.trim() ?? "";

  // 1. Exact full or primary role label match (e.g. "编码·复杂-X" with "编码·复杂")
  if (p === rl || (rlPrimary.length >= 2 && p === rlPrimary)) {
    return rest;
  }

  // 2. CJK role prefix contained in roleLabel (e.g. "编码" in "编码·界面复杂", "评审" in "代码评审")
  if (countHanChars(p) >= 2 && rl.includes(p)) {
    return rest;
  }

  // 3. Compound CJK role noun ending with primary role segment (e.g. "代码评审-X" with "评审·Claude")
  if (
    countHanChars(rlPrimary) >= 2 &&
    ONLY_HAN_RE.test(p) &&
    Array.from(p).length <= 4 &&
    p.endsWith(rlPrimary)
  ) {
    return rest;
  }

  // 4. English/ASCII role token match (e.g. "coder-auth" with "Simple Coder" or "coder-pro")
  if (p.length >= 3 && ASCII_ROLE_PREFIX_RE.test(p)) {
    const rlWords = new Set(rl.match(/[a-z0-9]+/g) ?? []);
    const pWords = p.split("-");
    if (pWords.every((w) => rlWords.has(w))) {
      return rest;
    }
  }

  return name;
}
