import { AppWindow, Check, Code2, Copy, Eye, Maximize2, RefreshCw } from "lucide-react";
import { memo, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { copyText } from "../lib/clipboard.ts";
import { HtmlArtifactFrame } from "./HtmlArtifactFrame.tsx";
import { Dialog, DialogHeader } from "./ui/dialog.tsx";
import { IconButton } from "./ui/icon-button.tsx";
import { SegmentedControl, type SegmentedOption } from "./ui/segmented-control.tsx";

type HtmlViewMode = "preview" | "code";

export interface MarkdownHtmlBlockProps {
  readonly source: string;
  /** `widget` fences run at once; plain `html` fences wait for the user to choose Preview. */
  readonly kind: "widget" | "html";
}

export const MarkdownHtmlBlock = memo(function MarkdownHtmlBlock({
  source,
  kind,
}: MarkdownHtmlBlockProps) {
  const { t } = useTranslation();
  const [view, setView] = useState<HtmlViewMode>(
    kind === "widget" ? "preview" : "code",
  );
  const [copied, setCopied] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);

  const viewOptions = useMemo<readonly SegmentedOption<HtmlViewMode>[]>(
    () => [
      {
        value: "preview",
        label: t("markdown.html.preview"),
        icon: <Eye strokeWidth={1.5} />,
      },
      {
        value: "code",
        label: t("markdown.html.code"),
        icon: <Code2 strokeWidth={1.5} />,
      },
    ],
    [t],
  );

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
          <AppWindow className="size-3.5 shrink-0" strokeWidth={1.5} />
          <span className="font-mono text-[11px] tracking-tight">{kind}</span>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <SegmentedControl
            size="sm"
            value={view}
            onValueChange={setView}
            options={viewOptions}
            ariaLabel={t("markdown.html.viewSwitchAria")}
          />
          <IconButton
            small
            disabled={view !== "preview"}
            label={t("inspector.refresh")}
            onClick={() => setReloadKey((k) => k + 1)}
          >
            <RefreshCw className="size-3.5" strokeWidth={1.5} />
          </IconButton>
          <IconButton
            small
            label={t("markdown.visual.expand")}
            onClick={() => setExpanded(true)}
          >
            <Maximize2 className="size-3.5" strokeWidth={1.5} />
          </IconButton>
          <IconButton
            small
            label={copied ? t("code.copied") : t("markdown.html.copy")}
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
        <HtmlArtifactFrame
          key={reloadKey}
          source={source}
          title={t("markdown.html.frameTitle")}
          autoHeight
        />
      ) : (
        <pre className="ui-fade-in max-h-[480px] overflow-auto py-2.5 text-[12.5px] leading-[19px] whitespace-pre">
          <code className="block px-3.5 font-mono text-[var(--fg)]">{source}</code>
        </pre>
      )}

      <Dialog
        open={expanded}
        onClose={() => setExpanded(false)}
        ariaLabel={t("markdown.html.frameTitle")}
        size="xl"
      >
        <DialogHeader
          leading={
            <span className="truncate text-[13px] font-medium text-[var(--fg)]">
              {t("markdown.html.frameTitle")}
            </span>
          }
          onClose={() => setExpanded(false)}
        />
        <div className="min-h-0 flex-1">
          <HtmlArtifactFrame
            source={source}
            title={t("markdown.html.frameTitle")}
          />
        </div>
      </Dialog>
    </div>
  );
});
