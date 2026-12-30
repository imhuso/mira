#!/usr/bin/env bun
/**
 * Automated Internationalization (i18n) Guardrails.
 *
 * Enforced on every `bun run check`:
 * 1. Locale catalog parity & hygiene:
 *    - `apps/desktop/src/locales/{en,zh-CN}/translation.json`
 *    - `packages/app/src/locales/{en,zh-CN}.json` and every `packages/app/src/locales/{en,zh-CN}/*.json`
 *    - `plugins/<id>/locales/{en,zh-CN}.json`
 *    Checks identical key sets, zero CJK characters in English catalogs, and zero leaked internal terms.
 * 2. Zero inline locale-flag / language-branching code across `apps/`, `packages/`, `plugins/`, `adapters/`:
 *    - Forbids `isEn`, `isZh`, `isEnglish`, `isChinese`, `isEnglishUiLanguage`, `isEnglishUi`,
 *      `isEnglishLocale`, `isEnglishLanguage`.
 *    - Forbids inline `i18n.language === ...`, `i18n.language.startsWith("zh")`, and
 *      `language/locale/lang/uiLanguage === "en" | "zh" | "zh-CN"` branching outside i18n bootstrap files.
 *    User-facing text must go through i18n catalogs (`t()` / `createCoreTranslator` / `createScopedTranslator`
 *    or typed `Record<UiLanguage, ...>` catalogs in plugins). Model-facing prompts and tool outputs must be
 *    single-source English.
 */
import * as fs from "node:fs";
import * as path from "node:path";

const ROOT = path.resolve(import.meta.dir, "..");
const SCAN_ROOTS = ["apps", "packages", "plugins", "adapters"] as const;

const INTERNAL_TERM_RE = /\bOMP\b|omp-|ADR-\d{4}|write agent:\/\//;
const CJK_RE = /\p{Script=Han}/u;

// Only i18n bootstrap/resolver modules and language-preference validators may compare concrete locale tags.
const LOCALE_RESOLVER_ALLOWLIST = new Set([
  "apps/desktop/src/i18n/index.ts",
  "packages/app/src/i18n/index.ts",
  "packages/app/src/mira-config.ts",
]);

const FORBIDDEN_FLAG_RE =
  /\b(?:isEn|isZh|isEnglish|isChinese|isEnglishUiLanguage|isEnglishUi|isEnglishLocale|isEnglishLanguage)\b/g;

const FORBIDDEN_INLINE_BRANCH_RE =
  /\b(?:i18n\.language|uiLanguage|language|locale|lang)\s*(?:\?\.\s*toLowerCase\(\)\s*\.\s*startsWith|\.\s*toLowerCase\(\)\s*\.\s*startsWith|\.\s*startsWith)\(\s*["'](?:zh|en)["']\s*\)|\b(?:i18n\.language|uiLanguage|language|locale|lang)\s*[!=]==?\s*["'](?:en|zh|zh-CN)["']/g;

function walkSourceFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (
      ent.name === "node_modules" ||
      ent.name === "dist" ||
      ent.name === "build" ||
      ent.name === ".git" ||
      ent.name === "test" ||
      ent.name === "__tests__"
    ) {
      continue;
    }
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      out.push(...walkSourceFiles(full));
    } else if (
      /\.(ts|tsx)$/.test(ent.name) &&
      !/\.(?:test|spec)\.(ts|tsx)$/.test(ent.name)
    ) {
      out.push(full);
    }
  }
  return out;
}

function collectKeys(obj: Record<string, unknown>, prefix = ""): string[] {
  return Object.entries(obj).flatMap(([k, v]) =>
    typeof v === "object" && v !== null && !Array.isArray(v)
      ? collectKeys(v as Record<string, unknown>, `${prefix}${k}.`)
      : [`${prefix}${k}`],
  );
}

const violations: string[] = [];

function checkCatalogPair(enPath: string, zhPath: string, label: string): number {
  if (!fs.existsSync(enPath)) {
    violations.push(`[I18N_CATALOG] Missing English catalog: ${path.relative(ROOT, enPath)}`);
    return 0;
  }
  if (!fs.existsSync(zhPath)) {
    violations.push(`[I18N_CATALOG] Missing Chinese catalog: ${path.relative(ROOT, zhPath)}`);
    return 0;
  }
  const enJson = JSON.parse(fs.readFileSync(enPath, "utf8")) as Record<string, unknown>;
  const zhJson = JSON.parse(fs.readFileSync(zhPath, "utf8")) as Record<string, unknown>;
  const enKeys = new Set(collectKeys(enJson));
  const zhKeys = new Set(collectKeys(zhJson));

  for (const k of zhKeys) {
    if (!enKeys.has(k)) {
      violations.push(`[I18N_PARITY] Missing key in ${label} (en): ${k}`);
    }
  }
  for (const k of enKeys) {
    if (!zhKeys.has(k)) {
      violations.push(`[I18N_PARITY] Missing key in ${label} (zh-CN): ${k}`);
    }
  }

  for (const [lang, filePath] of [
    ["en", enPath],
    ["zh-CN", zhPath],
  ] as const) {
    const rel = path.relative(ROOT, filePath);
    const lines = fs.readFileSync(filePath, "utf8").split("\n");
    lines.forEach((line, idx) => {
      if (INTERNAL_TERM_RE.test(line)) {
        violations.push(`[INTERNAL_TERM] ${rel}:${idx + 1}: leaked internal term -> ${line.trim()}`);
      }
      if (lang === "en" && CJK_RE.test(line)) {
        violations.push(`[EN_LOCALE_CJK] ${rel}:${idx + 1}: untranslated CJK text -> ${line.trim()}`);
      }
    });
  }
  return enKeys.size;
}

// 1. Check Desktop and Core locale catalogs
let totalCatalogKeys = 0;
totalCatalogKeys += checkCatalogPair(
  path.join(ROOT, "apps/desktop/src/locales/en/translation.json"),
  path.join(ROOT, "apps/desktop/src/locales/zh-CN/translation.json"),
  "desktop/translation.json",
);
totalCatalogKeys += checkCatalogPair(
  path.join(ROOT, "packages/app/src/locales/en.json"),
  path.join(ROOT, "packages/app/src/locales/zh-CN.json"),
  "core/root.json",
);

const coreEnDir = path.join(ROOT, "packages/app/src/locales/en");
const coreZhDir = path.join(ROOT, "packages/app/src/locales/zh-CN");
const coreDomains = new Set<string>();
if (fs.existsSync(coreEnDir)) {
  for (const f of fs.readdirSync(coreEnDir)) {
    if (f.endsWith(".json")) coreDomains.add(f);
  }
}
if (fs.existsSync(coreZhDir)) {
  for (const f of fs.readdirSync(coreZhDir)) {
    if (f.endsWith(".json")) coreDomains.add(f);
  }
}
for (const domainFile of [...coreDomains].sort()) {
  totalCatalogKeys += checkCatalogPair(
    path.join(coreEnDir, domainFile),
    path.join(coreZhDir, domainFile),
    `core/${domainFile}`,
  );
}

for (const plugin of fs.readdirSync(path.join(ROOT, "plugins")).sort()) {
  const dir = path.join(ROOT, "plugins", plugin, "locales");
  if (!fs.existsSync(dir)) continue;
  totalCatalogKeys += checkCatalogPair(
    path.join(dir, "en.json"),
    path.join(dir, "zh-CN.json"),
    `plugins/${plugin}`,
  );
}

// 2. Scan all source files for forbidden inline locale flags and branching
const allFiles = SCAN_ROOTS.flatMap((dir) => walkSourceFiles(path.join(ROOT, dir)));
for (const file of allFiles) {
  const rel = path.relative(ROOT, file).replace(/\\/g, "/");
  const isResolver = LOCALE_RESOLVER_ALLOWLIST.has(rel);
  const lines = fs.readFileSync(file, "utf8").split("\n");

  lines.forEach((line, idx) => {
    const trimmed = line.trim();
    if (trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*")) {
      return;
    }

    const flagMatches = line.match(FORBIDDEN_FLAG_RE);
    if (flagMatches) {
      violations.push(
        `[NO_INLINE_I18N_FLAG] ${rel}:${idx + 1}: disallowed inline locale flag (${[...new Set(flagMatches)].join(", ")}) — use i18n catalog (t() / createCoreTranslator / createScopedTranslator) for UI text, or single-source English for model-facing text`,
      );
    }

    if (!isResolver) {
      const branchMatches = line.match(FORBIDDEN_INLINE_BRANCH_RE);
      if (branchMatches) {
        violations.push(
          `[NO_INLINE_LOCALE_BRANCH] ${rel}:${idx + 1}: disallowed inline locale comparison (${branchMatches.join(", ")}) — use i18n catalog lookup instead of branching on language/locale`,
        );
      }
    }
  });
}

if (violations.length > 0) {
  console.error(`i18n check failed with ${violations.length} violation(s):`);
  for (const v of violations) {
    console.error(`  ✗ ${v}`);
  }
  process.exit(1);
}

console.log(
  `✓ i18n check passed (${allFiles.length} source files, ${totalCatalogKeys} locale keys across desktop, core and plugins)`,
);
