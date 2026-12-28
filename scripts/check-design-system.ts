#!/usr/bin/env bun
/**
 * Automated Design System & UX Guardrails.
 *
 * Enforced on every `bun run check`:
 * 1. Token separation: `apps/desktop/src/styles/tokens.css` exists and is imported by `index.css`.
 * 2. Zero raw Tailwind color palette classes (`zinc-*`, `gray-*`, `red-*`, `black`, `white`, etc.)
 *    and zero arbitrary hex classes (`bg-[#...]`, `text-[#...]`, etc.) in `apps/desktop/src`.
 * 3. Zero `@radix-ui/*` imports outside `apps/desktop/src/components/ui/`.
 * 4. Zero native HTML `title=` attributes (`<button|span|div|... title=...>`) in JSX (`use <Tooltip>`).
 * 5. Zero hover/focus `display` toggling (`hover:hidden`, `group-hover:hidden`, `group-hover:flex`, etc.)
 *    that causes Zero-Layout-Shift violations.
 * 5b. Zero native `<select>` and zero hand-styled bordered `<input>` / `<textarea>` outside
 *     `components/ui/` — use `Select` / `Input` or the shared `ui-input` field class.
 * 6. Bilingual locale parity (`zh-CN` === `en` key set) and zero internal term leaks
 *    (`OMP`, `omp-`, decision-record numbers, `write agent://`) in user-facing translations.
 */
import * as fs from "node:fs";
import * as path from "node:path";

const ROOT = path.resolve(import.meta.dir, "..");
const DESKTOP_SRC = path.join(ROOT, "apps/desktop/src");

function walkCodeFiles(dir: string): string[] {
  const out: string[] = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      out.push(...walkCodeFiles(full));
    } else if (/\.(ts|tsx)$/.test(ent.name)) {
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

// 1. Token separation check
const tokensCssPath = path.join(DESKTOP_SRC, "styles/tokens.css");
const indexCssPath = path.join(DESKTOP_SRC, "index.css");
if (!fs.existsSync(tokensCssPath)) {
  violations.push("[TOKENS] Missing apps/desktop/src/styles/tokens.css");
} else {
  const indexCss = fs.readFileSync(indexCssPath, "utf8");
  if (!indexCss.includes("./styles/tokens.css")) {
    violations.push("[TOKENS] apps/desktop/src/index.css must @import \"./styles/tokens.css\"");
  }
}

const RAW_PALETTE_RE =
  /\b(?:bg|text|border|ring|fill|stroke|from|via|to)-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|black|white)(?:-\d+|\/|\b)/g;
const ARBITRARY_HEX_RE =
  /\b(?:bg|text|border|ring|fill|stroke)-\[#[0-9a-fA-F]{3,8}\]/g;
const RADIX_IMPORT_RE = /from\s+["']@radix-ui\//;
const HTML_TITLE_RE =
  /<(?:button|span|div|a|p|img|svg|input|textarea|select|label|li|td|th|h[1-6])\b[^>]*\btitle=(?:\{|["'])/g;
const HOVER_DISPLAY_SHIFT_RE =
  /\b(?:hover|group-hover(?:\/[a-zA-Z0-9_-]+)?|focus-within):(?:hidden|inline-flex|flex|inline-block|block)\b/g;
// Quote-style side accent bars: coloured/thick left or right edge strips.
// 1px structural hairline dividers (e.g. code gutters, panel splits) are allowed.
const SIDE_ACCENT_BAR_RE =
  /\bborder-[lr]-(?:2|4|8|\[\d)|\bborder(?:Left|Right)(?:Color|Width)\s*:|border-(?:left|right)\s*:\s*(?:[2-9]|\d{2,})|inset\s+-?[1-9]\d*(?:\.\d+)?px\s+0\s+0\s/g;
const STROKE_16_RE = /\bstrokeWidth=\{1\.6\}/g;
const SUB_MIN_FONT_RE = /\btext-\[(?:9|10)px\]/g;
const I18N_DEFAULT_VALUE_RE =
  /\bt\(\s*["'][^"']+["']\s*,\s*\{[^}]*\bdefaultValue\s*:/g;
const SETTINGS_DIVIDE_Y_RE = /\bdivide-y\b/g;
// Bordered rounded containers (cards, rows, empty states) in settings must share the raised surface.
const SETTINGS_CARD_SURFACE_RE =
  /\brounded-(?:xl|\[(?:8|10|12)px\])\s+border\s+border-\[var\(--border\)\]\s+bg-\[var\(--(?:surface|control-bg|bg)\)\]/g;

// Settings cards come from settings-layout.tsx (docs/guidelines/settings-ui.md).
const SETTINGS_CARD_COPY_RE =
  /rounded-\[12px\] border border-\[var\(--border\)\] bg-\[var\(--surface-raised\)\]/;
// Pages written before settings-layout.tsx. Remove a file once it is migrated; never add one.
const SETTINGS_CARD_LEGACY = new Set(
  [
    "DefaultModelsSettingsTab.tsx",
    "MemorySettingsTab.tsx",
    "PluginsSettingsTab.tsx",
    "SettingsModal.tsx",
    "capabilities/GlobalInstructionsSettingsTab.tsx",
    "capabilities/GlobalMcpSettingsTab.tsx",
    "capabilities/GlobalSkillsSettingsTab.tsx",
    "capabilities/ProjectSections.tsx",
    "plugins/GithubAppIdentitySection.tsx",
    "plugins/GithubPreflightSection.tsx",
    "plugins/PluginCard.tsx",
    "plugins/PluginDetailView.tsx",
    "ProjectSettingsModal.tsx",
    "settings/AboutSettingsTab.tsx",
    "settings/AutomationSettingsTab.tsx",
    "settings/BrowserSettingsTab.tsx",
    "settings/ChangeGateSettingsSection.tsx",
    "settings/CliSettingsSection.tsx",
    "settings/CompactionSettingsSection.tsx",
    "settings/DaemonSettingsSection.tsx",
    "settings/DriverTakeoverSection.tsx",
    "settings/LayeredConfigTab.tsx",
    "settings/ModelRedirectsSection.tsx",
    "settings/NotificationChannelsSection.tsx",
    "settings/PowerSettingsSection.tsx",
    "settings/PrivacySettingsTab.tsx",
    "settings/PromptCacheSettingsSection.tsx",
    "settings/RemoteBindDialogs.tsx",
    "settings/RemoteSettingsTab.tsx",
    "settings/RetryFallbackSection.tsx",
    "settings/RoleDetailEditor.tsx",
    "settings/RuntimeSettingsTab.tsx",
    "settings/ShortcutsSettingsTab.tsx",
    "settings/TeamGuardAndProfileSection.tsx",
    "settings/ToolsSettingsTab.tsx",
    "settings/UpdateSettingsSection.tsx",
  ].map((file) => `apps/desktop/src/components/${file}`),
);

const codeFiles = walkCodeFiles(DESKTOP_SRC);
const fileContentByPath = new Map<string, string>();
for (const file of codeFiles) {
  fileContentByPath.set(file, fs.readFileSync(file, "utf8"));
}

for (const file of codeFiles) {
  const rel = path.relative(ROOT, file);
  const content = fileContentByPath.get(file)!;
  const lines = content.split("\n");
  const inUiPrimitives = rel.startsWith("apps/desktop/src/components/ui/");

  lines.forEach((line, idx) => {
    const trimmed = line.trim();
    if (trimmed.startsWith("//") || trimmed.startsWith("*")) return;

    const paletteMatches = line.match(RAW_PALETTE_RE);
    if (paletteMatches) {
      violations.push(
        `[RAW_COLOR] ${rel}:${idx + 1}: disallowed Tailwind palette class (${paletteMatches.join(", ")})`,
      );
    }

    const hexMatches = line.match(ARBITRARY_HEX_RE);
    if (hexMatches) {
      violations.push(
        `[HEX_CLASS] ${rel}:${idx + 1}: disallowed literal hex class (${hexMatches.join(", ")}) — use CSS token`,
      );
    }

    if (!inUiPrimitives && RADIX_IMPORT_RE.test(line)) {
      violations.push(
        `[RADIX_BOUNDARY] ${rel}:${idx + 1}: @radix-ui/* may only be imported inside components/ui/`,
      );
    }

    if (
      rel.startsWith("apps/desktop/src/components/") &&
      /\brevealInFileManager\b/.test(line)
    ) {
      violations.push(
        `[SINGLE_OPEN_IN_COMPONENT] ${rel}:${idx + 1}: use <OpenInControl /> instead of direct revealInFileManager() in components`,
      );
    }

    const shiftMatches = line.match(HOVER_DISPLAY_SHIFT_RE);
    if (shiftMatches) {
      violations.push(
        `[LAYOUT_SHIFT] ${rel}:${idx + 1}: disallowed hover/focus display toggle (${shiftMatches.join(", ")}) — use opacity transition`,
      );
    }

    const barMatches = line.match(SIDE_ACCENT_BAR_RE);
    if (barMatches) {
      violations.push(
        `[SIDE_ACCENT_BAR] ${rel}:${idx + 1}: quote-style side accent bar (${barMatches.join(", ")}) — use a soft tinted surface instead`,
      );
    }

    if (STROKE_16_RE.test(line)) {
      STROKE_16_RE.lastIndex = 0;
      violations.push(
        `[STROKE_WIDTH] ${rel}:${idx + 1}: use strokeWidth={1.5} instead of 1.6`,
      );
    }

    const tinyFontMatches = line.match(SUB_MIN_FONT_RE);
    if (tinyFontMatches) {
      violations.push(
        `[MIN_FONT_SIZE] ${rel}:${idx + 1}: disallowed sub-10.5px font size (${tinyFontMatches.join(", ")}) — use >= 10.5px`,
      );
    }

    const isSettingsFile =
      rel.includes("components/settings/") ||
      rel.includes("components/plugins/") ||
      rel.endsWith("SettingsModal.tsx") ||
      rel.endsWith("SettingsTab.tsx") ||
      rel.endsWith("ProjectSections.tsx");
    if (isSettingsFile && SETTINGS_CARD_SURFACE_RE.test(line)) {
      SETTINGS_CARD_SURFACE_RE.lastIndex = 0;
      violations.push(
        `[SETTINGS_CARD_SURFACE] ${rel}:${idx + 1}: settings cards use bg-[var(--surface-raised)], not --surface / --control-bg`,
      );
    }
    if (
      isSettingsFile &&
      !rel.endsWith("/settings-layout.tsx") &&
      !SETTINGS_CARD_LEGACY.has(rel) &&
      SETTINGS_CARD_COPY_RE.test(line)
    ) {
      violations.push(
        `[SETTINGS_LAYOUT] ${rel}:${idx + 1}: use <SettingsCard> from components/settings/settings-layout.tsx (docs/guidelines/settings-ui.md)`,
      );
    }
    if (isSettingsFile && SETTINGS_DIVIDE_Y_RE.test(line)) {
      SETTINGS_DIVIDE_Y_RE.lastIndex = 0;
      violations.push(
        `[SETTINGS_DIVIDE_Y] ${rel}:${idx + 1}: divide-y is disallowed in settings cards`,
      );
    }
  });

  for (const m of content.matchAll(I18N_DEFAULT_VALUE_RE)) {
    const lineNo = content.slice(0, m.index).split("\n").length;
    violations.push(
      `[I18N_DEFAULT_VALUE] ${rel}:${lineNo}: remove defaultValue from t() and add the key to locales`,
    );
  }

  if (file.endsWith(".tsx") && !inUiPrimitives) {
    for (const m of content.matchAll(/<select\b/g)) {
      const lineNo = content.slice(0, m.index).split("\n").length;
      violations.push(
        `[NATIVE_CONTROL] ${rel}:${lineNo}: native <select> — use <Select> from components/ui/select.tsx`,
      );
    }
    for (const m of content.matchAll(/<(input|textarea)\b(?![^\n]*\*\/)/g)) {
      const tail = content.slice(m.index);
      const tag = tail.slice(0, tail.search(/\/>|<\/textarea>/) + 2);
      if (/\bui-input\b|\bsr-only\b/.test(tag)) continue;
      if (/\bborder\b/.test(tag) && /\brounded/.test(tag)) {
        const lineNo = content.slice(0, m.index).split("\n").length;
        violations.push(
          `[NATIVE_CONTROL] ${rel}:${lineNo}: hand-styled bordered <${m[1]}> — use <Input> or the \`ui-input\` class`,
        );
      }
    }
  }

  if (file.endsWith(".tsx")) {
    for (const m of content.matchAll(HTML_TITLE_RE)) {
      const lineNo = content.slice(0, m.index).split("\n").length;
      violations.push(
        `[NATIVE_TITLE] ${rel}:${lineNo}: disallowed native HTML title= attribute — wrap in <Tooltip>`,
      );
    }

    // Hover-only opacity-0 elements revealed via group-hover*:opacity-100 must include `touch-reveal`
    // so touch/mobile users without hover can still see and tap them.
    const hoverRevealLineRe = /\bgroup-hover(?:\/[\w-]+)?:opacity-100\b/;
    const fileLines = content.split("\n");
    fileLines.forEach((line, idx) => {
      if (!hoverRevealLineRe.test(line)) return;
      const start = Math.max(0, idx - 3);
      const end = Math.min(fileLines.length - 1, idx + 3);
      const ctxSlice = fileLines.slice(start, end + 1).join("\n");
      if (!/\bopacity-0\b/.test(ctxSlice)) return;
      if (!/\btouch-reveal\b/.test(ctxSlice)) {
        violations.push(
          `[HOVER_ONLY_REVEAL] ${rel}:${idx + 1}: hover-only opacity-0 element uses group-hover*:opacity-100 without \`touch-reveal\` (inaccessible on touch devices)`,
        );
      }
    });
  }

  // Zustand v5 + React 19 `useSyncExternalStore` stability guard:
  // selectors without `useShallow` must never directly return a fresh `[]` or `{}` literal
  // (e.g. `return []`, `: []`, `?? []`, `=> ({`), which triggers React Error #185 infinite loops.
  const storeCallRe = /\buse[A-Z]\w*Store\s*\(/g;
  for (let m = storeCallRe.exec(content); m !== null; m = storeCallRe.exec(content)) {
    let cursor = m.index + m[0].length;
    let depth = 1;
    while (cursor < content.length && depth > 0) {
      const ch = content[cursor];
      if (ch === "(") depth++;
      else if (ch === ")") depth--;
      else if (ch === "\"" || ch === "'" || ch === "`") {
        const quote = ch;
        cursor++;
        while (cursor < content.length && content[cursor] !== quote) {
          if (content[cursor] === "\\") cursor++;
          cursor++;
        }
      }
      cursor++;
    }
    const callSlice = content.slice(m.index, cursor);
    if (callSlice.includes("useShallow")) continue;
    const unstableReturnMatch = callSlice.match(
      /(?:\breturn\s+(?:\[\s*\]|\{\s*\})|\?\?\s*(?:\[\s*\]|\{\s*\})|\|\|\s*(?:\[\s*\]|\{\s*\})|:\s*(?:\[\s*\]|\{\s*\})\s*(?:;|\)|,|\n)|=>\s*(?:\[\s*\]|\(\s*\{))/,
    );
    if (unstableReturnMatch) {
      const lineNo = content.slice(0, m.index).split("\n").length;
      violations.push(
        `[STORE_SELECTOR] ${rel}:${lineNo}: Zustand selector returns an uncached literal (${unstableReturnMatch[0].trim()}) — return a module-level EMPTY_* constant or reset cache ref to avoid React #185`,
      );
    }
  }
}

for (const rel of SETTINGS_CARD_LEGACY) {
  const content = fileContentByPath.get(path.join(ROOT, rel));
  if (content === undefined || !SETTINGS_CARD_COPY_RE.test(content)) {
    violations.push(`[SETTINGS_LAYOUT] ${rel}: migrated or gone, remove it from SETTINGS_CARD_LEGACY`);
  }
}

// Side accent bars are also forbidden in global stylesheets.
for (const cssFile of [indexCssPath, tokensCssPath]) {
  if (!fs.existsSync(cssFile)) continue;
  const rel = path.relative(ROOT, cssFile);
  fs.readFileSync(cssFile, "utf8")
    .split("\n")
    .forEach((line, idx) => {
      const m = line.match(SIDE_ACCENT_BAR_RE);
      if (m) {
        violations.push(
          `[SIDE_ACCENT_BAR] ${rel}:${idx + 1}: quote-style side accent bar (${m.join(", ")}) — use a soft tinted surface instead`,
        );
      }
    });
}

// 6. Bilingual parity & internal term guard
const zhPath = path.join(DESKTOP_SRC, "locales/zh-CN/translation.json");
const enPath = path.join(DESKTOP_SRC, "locales/en/translation.json");
const zhJson = JSON.parse(fs.readFileSync(zhPath, "utf8")) as Record<string, unknown>;
const enJson = JSON.parse(fs.readFileSync(enPath, "utf8")) as Record<string, unknown>;
const zhKeys = new Set(collectKeys(zhJson));
const enKeys = new Set(collectKeys(enJson));

for (const k of zhKeys) {
  if (!enKeys.has(k)) violations.push(`[I18N_PARITY] Missing key in en/translation.json: ${k}`);
}
for (const k of enKeys) {
  if (!zhKeys.has(k)) violations.push(`[I18N_PARITY] Missing key in zh-CN/translation.json: ${k}`);
}

const INTERNAL_TERM_RE = /\bOMP\b|omp-|ADR-\d{4}|write agent:\/\//;
const CJK_RE = /\p{Script=Han}/u;
for (const [label, filePath] of [
  ["zh-CN", zhPath],
  ["en", enPath],
] as const) {
  const raw = fs.readFileSync(filePath, "utf8");
  raw.split("\n").forEach((line, idx) => {
    if (INTERNAL_TERM_RE.test(line)) {
      violations.push(
        `[INTERNAL_TERM] locales/${label}/translation.json:${idx + 1}: leaked internal term -> ${line.trim()}`,
      );
    }
    if (label === "en" && CJK_RE.test(line)) {
      violations.push(
        `[EN_LOCALE_CJK] locales/en/translation.json:${idx + 1}: untranslated CJK text -> ${line.trim()}`,
      );
    }
  });
}

// 7. Theme readability: text on the composer tray (session plan, tray chips)
//    must stay readable in every built-in theme × light/dark.
{
  const tokenCss = fs
    .readFileSync(tokensCssPath, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "");
  type Vars = Record<string, string>;
  const tokenBlocks = [...tokenCss.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({
    sel: m[1]!.trim(),
    vars: Object.fromEntries(
      [...m[2]!.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map((d) => [d[1]!, d[2]!.trim()]),
    ) as Vars,
  }));
  const themeVars = (mode: "dark" | "light", id: string): Vars => {
    const base = tokenBlocks
      .filter(
        (b) =>
          (b.sel.includes(`html.${mode}`) && !b.sel.includes("data-theme")) ||
          (mode === "dark" && b.sel.startsWith(":root")),
      )
      .map((b) => b.vars);
    const own =
      tokenBlocks.find((b) => b.sel === `html.${mode}[data-theme="${id}"]`)?.vars ?? {};
    return Object.assign({}, ...base, id === "graphite" ? {} : own);
  };
  type RGBA = [number, number, number, number];
  const parse = (c: string, v: Vars): RGBA => {
    const ref = /^var\((--[\w-]+)\)$/.exec(c.trim());
    if (ref) return parse(v[ref[1]!] ?? "", v);
    if (c.startsWith("#")) {
      const h = c.slice(1);
      const f = h.length === 3 ? [...h].map((x) => x + x).join("") : h;
      return [
        Number.parseInt(f.slice(0, 2), 16),
        Number.parseInt(f.slice(2, 4), 16),
        Number.parseInt(f.slice(4, 6), 16),
        f.length === 8 ? Number.parseInt(f.slice(6, 8), 16) / 255 : 1,
      ];
    }
    const m = /^rgba?\(([\d.]+)[ ,]+([\d.]+)[ ,]+([\d.]+)(?:\s*[/,]\s*([\d.]+)(%?))?\)$/.exec(c.trim());
    if (!m) throw new Error(`[CONTRAST] cannot parse colour "${c}"`);
    return [+m[1]!, +m[2]!, +m[3]!, m[4] ? (m[5] ? +m[4] / 100 : +m[4]) : 1];
  };
  const over = (fg: RGBA, bg: RGBA): RGBA => [
    fg[0] * fg[3] + bg[0] * (1 - fg[3]),
    fg[1] * fg[3] + bg[1] * (1 - fg[3]),
    fg[2] * fg[3] + bg[2] * (1 - fg[3]),
    1,
  ];
  const lum = (c: RGBA) => {
    const [r, g, b] = c.slice(0, 3).map((x) => {
      const s = x / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  };
  const contrast = (a: RGBA, b: RGBA) => {
    const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
    return (hi! + 0.05) / (lo! + 0.05);
  };
  const themes = [
    "graphite", "mint", "sage", "paper", "amber", "nord", "tokyo", "catppuccin", "sakura",
  ];
  for (const id of themes) {
    for (const mode of ["light", "dark"] as const) {
      const v = themeVars(mode, id);
      const bg = parse(v["--bg"]!, v);
      const surfaceRaised = parse(v["--surface-raised"]!, v);
      const tray = parse(v["--composer-tray"]!, v);
      const hover = over(parse(v["--hover"]!, v), tray);
      const brand = parse(v["--brand"]!, v);
      const sendBg = parse(v["--send-bg"]!, v);
      const active = over([brand[0], brand[1], brand[2], 0.08], tray);
      const checks: [string, string, RGBA, number][] = [
        ["--fg-muted", "tray", tray, 4.5],
        ["--fg-muted", "tray+hover", hover, 4.5],
        ["--fg", "tray+active", active, 4.5],
        ["--fg-subtle", "bg (marks)", bg, 3],
        ["--fg-subtle", "surface-raised (marks)", surfaceRaised, 3],
        ["--fg-subtle", "tray (marks)", tray, 3],
        ["--success", "tray (marks)", tray, 3],
        ["--brand-fg", "--brand", brand, 4.5],
        ["--send-fg", "--send-bg", sendBg, 4.5],
      ];
      for (const [token, bgName, bgColor, min] of checks) {
        const ratio = contrast(over(parse(v[token]!, v), bgColor), bgColor);
        if (ratio < min) {
          violations.push(
            `[CONTRAST] ${id}/${mode}: ${token} on ${bgName} is ${ratio.toFixed(2)}:1 (< ${min}:1)`,
          );
        }
      }
    }
  }
}

// 8. Settings search anchor integrity: every SETTINGS_SEARCH_ITEMS id must exist as a DOM anchor or layered field key.
{
  const searchSrcPath = path.join(DESKTOP_SRC, "lib/settings-search.ts");
  const searchSrc =
    fileContentByPath.get(searchSrcPath) ??
    fs.readFileSync(searchSrcPath, "utf8");
  const explicitSettingIds = new Set<string>();
  const dynamicSettingKeys = new Set<string>();
  const templateSettingPrefixes = new Set<string>();
  for (const [f, src] of fileContentByPath.entries()) {
    if (f === searchSrcPath) continue;
    for (const m of src.matchAll(/(?:data-setting-id|<SettingsSection\s+id)="([^"]+)"/g)) {
      explicitSettingIds.add(m[1]!);
    }
    for (const m of src.matchAll(/\bkey:\s*"([^"]+)"/g)) {
      dynamicSettingKeys.add(m[1]!);
    }
    for (const m of src.matchAll(/data-setting-id=\{`([a-zA-Z0-9_-]+)\.\$\{/g)) {
      templateSettingPrefixes.add(m[1]!);
    }
  }
  const seenIds = new Set<string>();
  for (const m of searchSrc.matchAll(/\bid:\s*"([^"]+)"/g)) {
    const id = m[1]!;
    if (!id.includes(".")) continue; // skip tab meta ids ("general", "models", etc.)
    if (seenIds.has(id)) {
      violations.push(`[SETTINGS_SEARCH] Duplicate search item id "${id}" in settings-search.ts`);
      continue;
    }
    seenIds.add(id);
    const prefix = id.split(".")[0]!;
    const hasExplicit = explicitSettingIds.has(id);
    const hasDynamic = dynamicSettingKeys.has(id);
    const hasTemplatePrefix = templateSettingPrefixes.has(prefix);
    if (!hasExplicit && !hasDynamic && !hasTemplatePrefix) {
      violations.push(
        `[SETTINGS_SEARCH] Search item "${id}" has no matching data-setting-id="${id}" or layered key`,
      );
    }
  }
}

// 9. Anti-divergence guard: forbid separate mobile shell/pages and direct viewport/UA sniffing.
{
  const mobileDir = path.join(DESKTOP_SRC, "mobile");
  if (fs.existsSync(mobileDir)) {
    violations.push(
      "[NO_MOBILE_FORK] Forbidden directory apps/desktop/src/mobile/ exists (must use unified responsive layout)",
    );
  }

  const FORBIDDEN_MOBILE_FILE_RE = /(?:Mobile.*Page|MobileShell)/;
  const FORBIDDEN_VIEWPORT_API_RE =
    /\bwindow\.innerWidth\b|\bnavigator\.userAgent\b|matchMedia\(\s*["']\(max-width/;

  const VIEWPORT_API_WHITELIST = new Set([
    "apps/desktop/src/lib/layout-mode.ts", // Official layout-mode source of truth
    "apps/desktop/src/lib/use-visual-viewport.ts", // Official visual-viewport hook
    // Temporary whitelist for pre-existing usages (to be migrated/cleaned up):
    "apps/desktop/src/store/settings-store.ts", // line 429: initial sidebar width clamping
    "apps/desktop/src/App.tsx", // lines 464, 474: viewportWidth state
    "apps/desktop/src/main.tsx", // line 20: initial viewportWidth
    "apps/desktop/src/lib/keybindings.ts", // line 43: Mac/iOS platform detection via navigator.userAgent
    "apps/desktop/src/lib/hold-to-quit.ts", // line 31: platform detection via navigator.userAgent
    "apps/desktop/src/components/PerfHud.tsx", // lines 116, 316, 331: PerfHud pill horizontal clamping
  ]);

  for (const file of codeFiles) {
    const rel = path.relative(ROOT, file).replace(/\\/g, "/");
    const base = path.basename(file);
    if (FORBIDDEN_MOBILE_FILE_RE.test(base)) {
      violations.push(
        `[NO_MOBILE_FORK] ${rel}: forbidden mobile-specific file name (${base})`,
      );
    }
    if (VIEWPORT_API_WHITELIST.has(rel)) continue;
    const content = fileContentByPath.get(file)!;
    const lines = content.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i]!.match(FORBIDDEN_VIEWPORT_API_RE);
      if (m) {
        violations.push(
          `[NO_MOBILE_FORK] ${rel}:${i + 1}: disallowed direct viewport/UA API (${m[0]}). Use lib/layout-mode.ts or lib/use-visual-viewport.ts`,
        );
      }
    }
  }
}

if (violations.length > 0) {
  console.error(`Design system check failed with ${violations.length} violation(s):`);
  for (const v of violations) {
    console.error(`  ✗ ${v}`);
  }
  process.exit(1);
}

console.log(`✓ design-system check passed (${codeFiles.length} desktop source files, ${zhKeys.size} locale keys)`);
