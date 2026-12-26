import { memo, useEffect, useState } from "react";

type KatexModule = typeof import("katex");

const KATEX_CACHE_MAX = 200;
const katexHtmlCache = new Map<string, string>();
let katexModule: KatexModule | null = null;
let katexLoadPromise: Promise<KatexModule> | null = null;

function loadKatex(): Promise<KatexModule> {
  if (katexModule) return Promise.resolve(katexModule);
  if (!katexLoadPromise) {
    katexLoadPromise = Promise.all([
      import("katex"),
      import("katex/dist/katex.min.css"),
    ]).then(([mod]) => {
      const resolved = ("default" in mod ? mod.default : mod) as KatexModule;
      katexModule = resolved;
      return resolved;
    });
  }
  return katexLoadPromise;
}

function renderWithKatex(
  mod: KatexModule,
  latex: string,
  displayMode: boolean,
): string {
  const key = `${displayMode ? "D" : "I"}\0${latex}`;
  const cached = katexHtmlCache.get(key);
  if (cached !== undefined) return cached;

  const html = mod.renderToString(latex, {
    displayMode,
    throwOnError: false,
    strict: false,
    trust: false,
  });

  if (katexHtmlCache.size >= KATEX_CACHE_MAX) {
    const oldest = katexHtmlCache.keys().next().value;
    if (oldest !== undefined) katexHtmlCache.delete(oldest);
  }
  katexHtmlCache.set(key, html);
  return html;
}

export interface MarkdownMathProps {
  readonly latex: string;
  readonly display: boolean;
}

export const MarkdownMath = memo(function MarkdownMath({
  latex,
  display,
}: MarkdownMathProps) {
  const cacheKey = `${display ? "D" : "I"}\0${latex}`;
  const syncHtml =
    katexHtmlCache.get(cacheKey) ??
    (katexModule ? renderWithKatex(katexModule, latex, display) : null);

  const [asyncEntry, setAsyncEntry] = useState<{
    readonly key: string;
    readonly html: string;
  } | null>(null);

  useEffect(() => {
    if (syncHtml !== null) return;
    let cancelled = false;
    void loadKatex().then((mod) => {
      if (cancelled) return;
      const html = renderWithKatex(mod, latex, display);
      setAsyncEntry({ key: cacheKey, html });
    });
    return () => {
      cancelled = true;
    };
  }, [cacheKey, display, latex, syncHtml]);

  const html = syncHtml ?? (asyncEntry?.key === cacheKey ? asyncEntry.html : null);

  if (html === null) {
    return display ? (
      <div className="my-2.5 overflow-x-auto rounded-lg bg-[var(--surface)]/50 px-3 py-2 text-center font-mono text-[12.5px] text-[var(--fg-muted)]">
        {latex}
      </div>
    ) : (
      <code className="font-mono text-[var(--fg-muted)]">{latex}</code>
    );
  }

  if (display) {
    return (
      <div
        className="mira-math-display my-2.5 overflow-x-auto py-1 text-center"
        // KaTeX rendered with trust: false (strictly sanitized math markup)
        // biome-ignore lint/security/noDangerouslySetInnerHtml: KaTeX trust:false output
        dangerouslySetInnerHTML={{ __html: html }}
      />
    );
  }

  return (
    <span
      className="mira-math-inline"
      // biome-ignore lint/security/noDangerouslySetInnerHtml: KaTeX trust:false output
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
});
