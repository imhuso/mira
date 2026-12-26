/**
 * Safe SVG sanitizer for Markdown ` ```svg ` fenced code blocks.
 *
 * Strips executable/unsafe constructs (`<script>`, `<foreignObject>`, `<iframe>`,
 * `on*` event handlers, `javascript:` URIs, external resource loads) and scopes
 * internal `id` / `url(#...)` / `href="#..."` references per instance so multiple
 * inline SVG diagrams in one conversation never collide in the DOM.
 */

const BLOCKED_TAGS = [
  "script",
  "foreignObject",
  "iframe",
  "object",
  "embed",
  "applet",
  "meta",
  "link",
  "base",
];

const BLOCKED_TAG_PAIR_RE = new RegExp(
  `<(${BLOCKED_TAGS.join("|")})\\b[^>]*>[\\s\\S]*?<\\/\\1\\s*>`,
  "gi",
);
const BLOCKED_TAG_SELF_RE = new RegExp(
  `<(${BLOCKED_TAGS.join("|")})\\b[^>]*\\/?>`,
  "gi",
);

const EVENT_ATTR_RE =
  /\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi;

const UNSAFE_URI_ATTR_RE =
  /\s+(?:xlink:)?(?:href|src|action|formaction)\s*=\s*(?:"\s*(?:javascript:|vbscript:|data:(?!image\/(?:png|jpeg|webp|gif);base64,)|https?:|\/\/)[^"]*"|'\s*(?:javascript:|vbscript:|data:(?!image\/(?:png|jpeg|webp|gif);base64,)|https?:|\/\/)[^']*')/gi;

const UNSAFE_ANIMATE_HREF_RE =
  /<(?:animate|set)\b[^>]*\battributeName\s*=\s*["'](?:xlink:)?href["'][^>]*\/?>/gi;

function sanitizeStyleBlock(css: string): string {
  return css
    .replace(/@import\b[^;]*;?/gi, "")
    .replace(/expression\s*\([^)]*\)/gi, "")
    .replace(/url\(\s*["']?\s*(?:https?:|\/\/|javascript:|vbscript:|data:)[^)]*\)/gi, "none");
}

function scopeSvgElementIds(svg: string, prefix: string): string {
  const safe = prefix.replace(/[^a-zA-Z0-9_-]/g, "");
  if (!safe) return svg;

  const ids = new Set<string>();
  svg.replace(/\bid\s*=\s*(?:"([^"]+)"|'([^']+)')/g, (_m, a: string | undefined, b: string | undefined) => {
    const id = a ?? b;
    if (id) ids.add(id);
    return "";
  });

  if (ids.size === 0) return svg;

  let out = svg;
  for (const id of ids) {
    const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const scoped = `${safe}-${id}`;
    out = out
      .replace(new RegExp(`(\\bid\\s*=\\s*["'])${escaped}(["'])`, "g"), `$1${scoped}$2`)
      .replace(new RegExp(`(url\\(\\s*["']?#)${escaped}(["']?\\s*\\))`, "g"), `$1${scoped}$2`)
      .replace(new RegExp(`((?:xlink:)?href\\s*=\\s*["']#)${escaped}(["'])`, "g"), `$1${scoped}$2`);
  }
  return out;
}

function normalizeRootSvgTag(svg: string): string {
  return svg.replace(/<svg\b([^>]*)>/i, (_match, rawAttrs: string) => {
    let attrs = rawAttrs;
    if (!/\bxmlns\s*=/.test(attrs)) {
      attrs += ' xmlns="http://www.w3.org/2000/svg"';
    }
    if (!/\bviewBox\s*=/i.test(attrs)) {
      const wMatch = attrs.match(/\bwidth\s*=\s*["']\s*(\d+(?:\.\d+)?)(?:px)?\s*["']/i);
      const hMatch = attrs.match(/\bheight\s*=\s*["']\s*(\d+(?:\.\d+)?)(?:px)?\s*["']/i);
      if (wMatch?.[1] && hMatch?.[1]) {
        attrs += ` viewBox="0 0 ${wMatch[1]} ${hMatch[1]}"`;
      }
    }
    return `<svg${attrs}>`;
  });
}

/**
 * Extracts and sanitizes a standalone `<svg>...</svg>` document.
 * Returns `null` if the input does not contain a complete `<svg>` root element.
 */
export function sanitizeSvg(raw: string, idPrefix?: string): string | null {
  const start = raw.search(/<svg[\s>]/i);
  if (start < 0) return null;
  const endMatch = /<\/svg\s*>/i.exec(raw.slice(start));
  if (!endMatch) return null;

  let svg = raw.slice(start, start + endMatch.index + endMatch[0].length);

  // Strip comments and CDATA wrappers that could hide dangerous tags
  svg = svg.replace(/<!--[\s\S]*?-->/g, "");

  // Strip blocked elements (paired and self-closing)
  svg = svg
    .replace(BLOCKED_TAG_PAIR_RE, "")
    .replace(BLOCKED_TAG_SELF_RE, "")
    .replace(UNSAFE_ANIMATE_HREF_RE, "");

  // Sanitize inline <style> blocks
  svg = svg.replace(
    /<style\b([^>]*)>([\s\S]*?)<\/style\s*>/gi,
    (_m, attrs: string, css: string) => `<style${attrs}>${sanitizeStyleBlock(css)}</style>`,
  );

  // Strip event handlers and unsafe URIs
  svg = svg
    .replace(EVENT_ATTR_RE, "")
    .replace(UNSAFE_URI_ATTR_RE, "");

  // Normalize root <svg> attributes (xmlns + responsive viewBox)
  svg = normalizeRootSvgTag(svg);

  // Scope internal IDs per instance
  if (idPrefix) {
    svg = scopeSvgElementIds(svg, idPrefix);
  }

  return svg;
}

const CSS_VAR_RE = /var\(\s*(--[\w-]+)\s*(?:,\s*([^)]*))?\)/g;

/**
 * Resolves `var(--token)` references inside an SVG against live computed styles
 * so it renders with accurate theme colors inside an isolated `<img>` (e.g. ImageLightbox).
 */
export function svgToLightboxDataUrl(
  svg: string,
  container?: HTMLElement | null,
): string {
  let resolved = svg;
  if (typeof window !== "undefined") {
    const target = container ?? document.documentElement;
    const style = window.getComputedStyle(target);
    const rootStyle = window.getComputedStyle(document.documentElement);
    const lookup = (varName: string): string =>
      style.getPropertyValue(varName).trim() ||
      rootStyle.getPropertyValue(varName).trim();

    // Two passes resolve one level of indirection (e.g. --c1: var(--info)).
    for (let pass = 0; pass < 2; pass++) {
      resolved = resolved.replace(
        CSS_VAR_RE,
        (match, name: string, fallback: string | undefined) => {
          const val = lookup(name);
          if (val) return val;
          return fallback?.trim() || match;
        },
      );
    }

    const bg = lookup("--code-bg") || lookup("--bg");
    if (bg) {
      resolved = resolved.replace(
        /<svg\b([^>]*)>/i,
        (_m, attrs: string) => {
          if (/\bstyle\s*=/i.test(attrs)) {
            return `<svg${attrs}>`;
          }
          return `<svg${attrs} style="background:${bg};border-radius:12px;">`;
        },
      );
    }
  }
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(resolved)}`;
}
