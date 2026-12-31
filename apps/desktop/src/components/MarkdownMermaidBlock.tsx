import { copyText } from "../lib/clipboard.ts";
import {
  AlertTriangle,
  Check,
  Code2,
  Copy,
  Eye,
  GitBranch,
  Maximize2,
} from "lucide-react";
import { memo, useEffect, useId, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { BoundedCache } from "../lib/bounded-cache.ts";
import { svgToLightboxDataUrl } from "../lib/svg-sanitize.ts";
import { openImageLightbox } from "./ImageLightbox.tsx";
import { IconButton } from "./ui/icon-button.tsx";
import {
  SegmentedControl,
  type SegmentedOption,
} from "./ui/segmented-control.tsx";

type MermaidViewMode = "preview" | "code";

const MERMAID_CACHE_MAX = 80;
const MERMAID_CACHE_MAX_CHARS = 1_200_000;
const mermaidSvgCache = new BoundedCache<string, string>({
  maxCost: MERMAID_CACHE_MAX_CHARS,
  maxEntries: MERMAID_CACHE_MAX,
});
let mermaidModulePromise: Promise<typeof import("mermaid")> | null = null;
let renderQueue: Promise<unknown> = Promise.resolve();
let renderSeq = 0;

function getMermaid() {
  if (!mermaidModulePromise) {
    mermaidModulePromise = import("mermaid");
  }
  return mermaidModulePromise;
}

function readThemeSignature(): string {
  if (typeof document === "undefined") return "dark:graphite";
  const el = document.documentElement;
  const mode = el.classList.contains("light") ? "light" : "dark";
  const theme = el.getAttribute("data-skin") ?? el.getAttribute("data-theme") ?? "graphite";
  return `${mode}:${theme}`;
}

function readMermaidThemeVariables(isDark: boolean): Record<string, string> {
  if (typeof window === "undefined") return {};
  const style = window.getComputedStyle(document.documentElement);
  const v = (name: string, fallback: string) =>
    style.getPropertyValue(name).trim() || fallback;

  const fg = v("--fg", isDark ? "#ededf0" : "#18181b");
  const muted = v("--fg-muted", isDark ? "#a0a0ab" : "#52525b");
  const surface = v("--surface-raised", isDark ? "#212126" : "#ffffff");
  const cluster = v("--surface", isDark ? "#1c1c20" : "#f0f1f4");
  const border = v("--border-strong", isDark ? "#3f3f46" : "#d4d4d8");
  const brand = v("--brand", isDark ? "#6b93f6" : "#3b63d4");
  const font = v(
    "--font-sans",
    "-apple-system, BlinkMacSystemFont, 'SF Pro Text', sans-serif",
  );

  return {
    darkMode: String(isDark),
    background: "transparent",
    fontFamily: font,
    fontSize: "13px",
    primaryColor: surface,
    primaryTextColor: fg,
    primaryBorderColor: border,
    secondaryColor: cluster,
    secondaryTextColor: fg,
    secondaryBorderColor: border,
    tertiaryColor: cluster,
    tertiaryTextColor: fg,
    tertiaryBorderColor: border,
    lineColor: muted,
    textColor: fg,
    mainBkg: surface,
    nodeBorder: border,
    clusterBkg: cluster,
    clusterBorder: border,
    titleColor: fg,
    edgeLabelBackground: surface,
    actorBkg: surface,
    actorBorder: border,
    actorTextColor: fg,
    actorLineColor: muted,
    signalColor: muted,
    signalTextColor: fg,
    // Entity attribute rows; the derived defaults are unreadable on dark surfaces.
    rowOdd: surface,
    rowEven: cluster,
    noteBkgColor: cluster,
    noteTextColor: fg,
    noteBorderColor: brand,
    activationBkgColor: cluster,
    activationBorderColor: brand,
  };
}

function setCachedSvg(key: string, svg: string, sourceChars: number): void {
  mermaidSvgCache.set(key, svg, sourceChars + svg.length);
}

async function renderMermaidSvg(
  source: string,
  themeSig: string,
): Promise<string> {
  const cacheKey = `${themeSig}\0${source}`;
  const cached = mermaidSvgCache.get(cacheKey);
  if (cached) return cached;

  const task = renderQueue.then(async () => {
    const rechecked = mermaidSvgCache.get(cacheKey);
    if (rechecked) return rechecked;

    const mod = await getMermaid();
    const mermaid = mod.default;
    const isDark = !themeSig.startsWith("light:");
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: "strict",
      theme: "base",
      themeVariables: readMermaidThemeVariables(isDark),
      suppressErrorRendering: true,
    });

    const id = `mira-mmd-${++renderSeq}`;
    const { svg } = await mermaid.render(id, source);
    setCachedSvg(cacheKey, svg, source.length);
    return svg;
  });

  renderQueue = task.catch(() => {});
  return task;
}

function useThemeSignature(): string {
  const [sig, setSig] = useState(readThemeSignature);
  useEffect(() => {
    if (typeof document === "undefined") return;
    const el = document.documentElement;
    const obs = new MutationObserver(() => {
      setSig(readThemeSignature());
    });
    obs.observe(el, {
      attributes: true,
      attributeFilter: ["class", "data-theme", "data-skin"],
    });
    return () => obs.disconnect();
  }, []);
  return sig;
}

export interface MarkdownMermaidBlockProps {
  readonly source: string;
}

export const MarkdownMermaidBlock = memo(function MarkdownMermaidBlock({
  source,
}: MarkdownMermaidBlockProps) {
  const { t } = useTranslation();
  const rawId = useId();
  const themeSig = useThemeSignature();
  const previewRef = useRef<HTMLDivElement>(null);
  const [view, setView] = useState<MermaidViewMode>("preview");
  const [copied, setCopied] = useState(false);

  const cacheKey = `${themeSig}\0${source}`;
  const [state, setState] = useState<{
    readonly key: string;
    readonly svg: string | null;
    readonly error: string | null;
  }>(() => {
    const cached = mermaidSvgCache.get(cacheKey);
    return cached
      ? { key: cacheKey, svg: cached, error: null }
      : { key: "", svg: null, error: null };
  });

  useEffect(() => {
    const cached = mermaidSvgCache.get(cacheKey);
    if (cached) {
      setState({ key: cacheKey, svg: cached, error: null });
      return;
    }
    let cancelled = false;
    void renderMermaidSvg(source, themeSig).then(
      (svg) => {
        if (!cancelled) {
          setState({ key: cacheKey, svg, error: null });
        }
      },
      (err: unknown) => {
        if (!cancelled) {
          const msg = err instanceof Error ? err.message : String(err);
          setState({ key: cacheKey, svg: null, error: msg });
        }
      },
    );
    return () => {
      cancelled = true;
    };
  }, [cacheKey, source, themeSig]);

  const currentSvg = state.key === cacheKey ? state.svg : null;
  const currentError = state.key === cacheKey ? state.error : null;
  const effectiveView: MermaidViewMode = currentError ? "code" : view;

  const viewOptions = useMemo<readonly SegmentedOption<MermaidViewMode>[]>(
    () => [
      {
        value: "preview",
        label: t("markdown.svg.preview"),
        icon: <Eye strokeWidth={1.5} />,
        disabled: Boolean(currentError),
      },
      {
        value: "code",
        label: t("markdown.svg.code"),
        icon: <Code2 strokeWidth={1.5} />,
      },
    ],
    [currentError, t],
  );

  const copyPayload = () => {
    const payload =
      effectiveView === "preview" && currentSvg ? currentSvg : source;
    void copyText(payload).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };

  return (
    <div
      data-mermaid-id={rawId}
      className="my-2.5 overflow-hidden rounded-xl border border-[var(--border)] bg-[var(--code-bg)]"
    >
      <div className="flex h-8.5 items-center justify-between gap-2 border-b border-[var(--border)] px-3 select-none">
        <div className="flex min-w-0 items-center gap-1.5 text-[11px] text-[var(--fg-subtle)]">
          <GitBranch className="size-3.5 shrink-0" strokeWidth={1.5} />
          <span className="font-mono text-[11px] tracking-tight">mermaid</span>
          {currentError && (
            <span className="inline-flex min-w-0 items-center gap-1 truncate text-[11px] text-[var(--warning)]">
              <AlertTriangle className="size-3 shrink-0" strokeWidth={1.75} />
              <span className="truncate">{t("markdown.mermaid.parseError")}</span>
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <SegmentedControl
            size="sm"
            value={effectiveView}
            onValueChange={setView}
            options={viewOptions}
            ariaLabel={t("markdown.mermaid.viewSwitchAria")}
          />
          <IconButton
            small
            disabled={effectiveView !== "preview" || !currentSvg}
            label={t("markdown.visual.expand")}
            onClick={() => {
              if (!currentSvg) return;
              openImageLightbox([
                {
                  src: svgToLightboxDataUrl(currentSvg, previewRef.current),
                  name: "Mermaid",
                },
              ]);
            }}
          >
            <Maximize2 className="size-3.5" strokeWidth={1.5} />
          </IconButton>
          <IconButton
            small
            label={
              copied
                ? t("code.copied")
                : effectiveView === "preview"
                  ? t("markdown.table.copySvg")
                  : t("code.copy")
            }
            onClick={copyPayload}
          >
            {copied ? (
              <Check className="size-3.5 text-[var(--success)]" strokeWidth={2} />
            ) : (
              <Copy className="size-3.5" strokeWidth={1.5} />
            )}
          </IconButton>
        </div>
      </div>

      {effectiveView === "preview" ? (
        currentSvg ? (
          <div
            ref={previewRef}
            className="mira-mermaid-chart ui-fade-in overflow-x-auto px-3.5 py-3"
            // Mermaid rendered with securityLevel: "strict"
            // biome-ignore lint/security/noDangerouslySetInnerHtml: strict-mode Mermaid SVG
            dangerouslySetInnerHTML={{ __html: currentSvg }}
          />
        ) : (
          <div className="flex h-28 items-center justify-center text-[12px] text-[var(--fg-subtle)]">
            {t("markdown.mermaid.rendering")}
          </div>
        )
      ) : (
        <pre className="ui-fade-in overflow-x-auto py-2.5 text-[12.5px] leading-[19px] whitespace-pre">
          <code className="block px-3.5 font-mono text-[var(--fg)]">
            {source}
          </code>
        </pre>
      )}
    </div>
  );
});
