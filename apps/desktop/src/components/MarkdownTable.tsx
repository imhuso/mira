import { copyText } from "../lib/clipboard.ts";
import { BarChart2, Check, Copy, Maximize2, Table2 } from "lucide-react";
import { memo, type ReactNode, useEffect, useId, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TableChartResult } from "../lib/auto-chart/index.ts";
import { svgToLightboxDataUrl } from "../lib/svg-sanitize.ts";
import { openImageLightbox } from "./ImageLightbox.tsx";
import { IconButton } from "./ui/icon-button.tsx";
import { SegmentedControl, type SegmentedOption } from "./ui/segmented-control.tsx";

interface CachedTableData {
  readonly extracted: { readonly headers: readonly string[]; readonly rows: readonly (readonly string[])[] } | null;
  readonly chart: TableChartResult | null;
}

const chartCacheByNode = new WeakMap<object, CachedTableData>();
let autoChartModulePromise: Promise<typeof import("../lib/auto-chart/index.ts")> | null = null;
function loadAutoChart() {
  if (!autoChartModulePromise) {
    autoChartModulePromise = import("../lib/auto-chart/index.ts");
  }
  return autoChartModulePromise;
}

type TableViewMode = "chart" | "table";

export interface MarkdownTableProps {
  readonly node?: unknown;
  readonly children?: ReactNode;
  readonly streaming?: boolean;
}

export const MarkdownTable = memo(function MarkdownTable({
  node,
  children,
  streaming = false,
}: MarkdownTableProps) {
  const { t } = useTranslation();
  const rawId = useId();
  const chartBoxRef = useRef<HTMLDivElement>(null);
  const [view, setView] = useState<TableViewMode>("chart");
  const [copied, setCopied] = useState(false);

  const [tableData, setTableData] = useState<CachedTableData>(() =>
    !streaming && node && typeof node === "object"
      ? (chartCacheByNode.get(node) ?? { extracted: null, chart: null })
      : { extracted: null, chart: null },
  );
  const { extracted, chart } = tableData;

  useEffect(() => {
    if (streaming || !node || typeof node !== "object") {
      setTableData({ extracted: null, chart: null });
      return;
    }
    const hit = chartCacheByNode.get(node);
    if (hit) {
      setTableData(hit);
      return;
    }
    let cancelled = false;
    void loadAutoChart()
      .then(({ extractTableFromHast, renderTableChart }) => {
        if (cancelled) return;
        const ext = extractTableFromHast(node);
        const rendered = ext
          ? renderTableChart(ext.headers, ext.rows, `mc${rawId}`)
          : null;
        const entry: CachedTableData = { extracted: ext, chart: rendered };
        chartCacheByNode.set(node, entry);
        setTableData(entry);
      })
      .catch(() => {
        if (!cancelled) setTableData({ extracted: null, chart: null });
      });
    return () => {
      cancelled = true;
    };
  }, [node, streaming, rawId]);

  const viewOptions = useMemo<readonly SegmentedOption<TableViewMode>[]>(
    () => [
      {
        value: "chart",
        label: t("markdown.table.chart"),
        icon: <BarChart2 strokeWidth={1.5} />,
      },
      {
        value: "table",
        label: t("markdown.table.table"),
        icon: <Table2 strokeWidth={1.5} />,
      },
    ],
    [t],
  );

  if (!chart) {
    return (
      <div className="my-2 overflow-x-auto rounded-xl border border-[var(--border)]">
        <table>{children}</table>
      </div>
    );
  }

  const copyPayload = () => {
    const text =
      view === "chart"
        ? chart.svg
        : extracted
          ? [
              extracted.headers.join("\t"),
              ...extracted.rows.map((r) => r.join("\t")),
            ].join("\n")
          : "";
    if (!text) return;
    void copyText(text).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };

  return (
    <div className="my-2.5 overflow-hidden rounded-xl border border-[var(--border)] bg-[var(--code-bg)]">
      <div className="flex h-8.5 items-center justify-between gap-2 border-b border-[var(--border)] px-3 select-none">
        <div className="flex min-w-0 items-center gap-1.5 text-[11px] text-[var(--fg-subtle)]">
          <BarChart2 className="size-3.5 shrink-0" strokeWidth={1.5} />
          <span className="truncate font-medium">
            {t(`markdown.table.kind.${chart.kind}`)}
          </span>
          <span className="text-[var(--border-strong)]">·</span>
          <span className="shrink-0 font-mono text-[10.5px] tabular-nums">
            {t("markdown.table.rows", { count: chart.rowCount })}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <SegmentedControl
            size="sm"
            value={view}
            onValueChange={setView}
            options={viewOptions}
            ariaLabel={t("markdown.table.viewSwitchAria")}
          />
          <IconButton
            small
            disabled={view !== "chart"}
            label={t("markdown.visual.expand")}
            onClick={() => {
              openImageLightbox([
                {
                  src: svgToLightboxDataUrl(chart.svg, chartBoxRef.current),
                  name: chart.title || t(`markdown.table.kind.${chart.kind}`),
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
                : view === "chart"
                  ? t("markdown.table.copySvg")
                  : t("markdown.table.copyTable")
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

      {view === "chart" ? (
        <div
          ref={chartBoxRef}
          className="mira-auto-chart ui-fade-in overflow-x-auto px-3.5 py-3"
          // SVG is deterministically generated by local chart-svg.ts with all text XML-escaped.
          // biome-ignore lint/security/noDangerouslySetInnerHtml: trusted local XML-escaped SVG chart
          dangerouslySetInnerHTML={{ __html: chart.svg }}
        />
      ) : (
        <div className="ui-fade-in overflow-x-auto">
          <table>{children}</table>
        </div>
      )}
    </div>
  );
});
