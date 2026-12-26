import { copyText } from "../lib/clipboard.ts";
import { Check, Code2, Copy, Eye, Maximize2, Shapes } from "lucide-react";
import { memo, useId, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { sanitizeSvg, svgToLightboxDataUrl } from "../lib/svg-sanitize.ts";
import { openImageLightbox } from "./ImageLightbox.tsx";
import { IconButton } from "./ui/icon-button.tsx";
import { SegmentedControl, type SegmentedOption } from "./ui/segmented-control.tsx";

type SvgViewMode = "preview" | "code";

export interface MarkdownSvgBlockProps {
  readonly source: string;
}

export const MarkdownSvgBlock = memo(function MarkdownSvgBlock({
  source,
}: MarkdownSvgBlockProps) {
  const { t } = useTranslation();
  const rawId = useId();
  const previewRef = useRef<HTMLDivElement>(null);
  const [view, setView] = useState<SvgViewMode>("preview");
  const [copied, setCopied] = useState(false);

  const sanitized = useMemo(
    () => sanitizeSvg(source, `msvg${rawId}`),
    [source, rawId],
  );

  const viewOptions = useMemo<readonly SegmentedOption<SvgViewMode>[]>(
    () => [
      {
        value: "preview",
        label: t("markdown.svg.preview"),
        icon: <Eye strokeWidth={1.5} />,
      },
      {
        value: "code",
        label: t("markdown.svg.code"),
        icon: <Code2 strokeWidth={1.5} />,
      },
    ],
    [t],
  );

  if (!sanitized) {
    return null;
  }

  const copySource = () => {
    void copyText(source).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };

  return (
    <div className="my-2.5 overflow-hidden rounded-xl border border-[var(--border)] bg-[var(--code-bg)]">
      <div className="flex h-8.5 items-center justify-between gap-2 border-b border-[var(--border)] px-3 select-none">
        <div className="flex min-w-0 items-center gap-1.5 text-[11px] text-[var(--fg-subtle)]">
          <Shapes className="size-3.5 shrink-0" strokeWidth={1.5} />
          <span className="font-mono text-[11px] tracking-tight">svg</span>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <SegmentedControl
            size="sm"
            value={view}
            onValueChange={setView}
            options={viewOptions}
            ariaLabel={t("markdown.svg.viewSwitchAria")}
          />
          <IconButton
            small
            disabled={view !== "preview"}
            label={t("markdown.visual.expand")}
            onClick={() => {
              openImageLightbox([
                {
                  src: svgToLightboxDataUrl(sanitized, previewRef.current),
                  name: "SVG",
                },
              ]);
            }}
          >
            <Maximize2 className="size-3.5" strokeWidth={1.5} />
          </IconButton>
          <IconButton
            small
            label={copied ? t("code.copied") : t("markdown.table.copySvg")}
            onClick={copySource}
          >
            {copied ? (
              <Check className="size-3.5 text-[var(--success)]" strokeWidth={2} />
            ) : (
              <Copy className="size-3.5" strokeWidth={1.5} />
            )}
          </IconButton>
        </div>
      </div>

      {view === "preview" ? (
        <div
          ref={previewRef}
          className="mira-auto-chart ui-fade-in overflow-x-auto px-3.5 py-3"
          // Sanitized by local svg-sanitize.ts (strips scripts, event handlers, foreignObject, unsafe URIs).
          // biome-ignore lint/security/noDangerouslySetInnerHtml: sanitized SVG figure
          dangerouslySetInnerHTML={{ __html: sanitized }}
        />
      ) : (
        <pre className="ui-fade-in overflow-x-auto py-2.5 text-[12.5px] leading-[19px] whitespace-pre">
          <code className="block px-3.5 font-mono text-[var(--fg)]">{source}</code>
        </pre>
      )}
    </div>
  );
});
