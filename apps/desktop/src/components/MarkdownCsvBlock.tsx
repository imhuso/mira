import { copyText } from "../lib/clipboard.ts";
import { BarChart2, Check, Code2, Copy, Maximize2, Table2 } from "lucide-react";
import { memo, useEffect, useId, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TableChartResult } from "../lib/auto-chart/index.ts";
import { svgToLightboxDataUrl } from "../lib/svg-sanitize.ts";
import { openImageLightbox } from "./ImageLightbox.tsx";
import { FileTypeIcon } from "./ui/file-type-icon.tsx";
import { IconButton } from "./ui/icon-button.tsx";
import { SegmentedControl, type SegmentedOption } from "./ui/segmented-control.tsx";

export interface ParsedDelimitedTable {
  readonly headers: readonly string[];
  readonly rows: readonly (readonly string[])[];
}

/**
 * Parses CSV or TSV text (RFC 4180 quoted fields supported) into header + rows.
 * Returns `null` if the input does not look like a structured multi-column table.
 */
export function parseDelimitedTable(
  source: string,
  delimiter: "," | "\t",
): ParsedDelimitedTable | null {
  const trimmed = source.trim();
  if (!trimmed || trimmed.length > 150_000) return null;

  const records: string[][] = [];
  let currentRow: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (trimmed[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"' && field.length === 0) {
      inQuotes = true;
    } else if (ch === delimiter) {
      currentRow.push(field.trim());
      field = "";
    } else if (ch === "\r") {
      if (trimmed[i + 1] === "\n") i++;
      currentRow.push(field.trim());
      if (currentRow.some((cell) => cell.length > 0)) {
        records.push(currentRow);
      }
      currentRow = [];
      field = "";
    } else if (ch === "\n") {
      currentRow.push(field.trim());
      if (currentRow.some((cell) => cell.length > 0)) {
        records.push(currentRow);
      }
      currentRow = [];
      field = "";
    } else {
      field += ch;
    }
  }

  if (field.length > 0 || currentRow.length > 0) {
    currentRow.push(field.trim());
    if (currentRow.some((cell) => cell.length > 0)) {
      records.push(currentRow);
    }
  }

  if (records.length < 2) return null;
  const headers = records[0]!;
  if (headers.length < 2 || headers.length > 32) return null;

  const rows = records.slice(1, 201).map((row) => {
    if (row.length === headers.length) return row;
    if (row.length < headers.length) {
      return [...row, ...Array<string>(headers.length - row.length).fill("")];
    }
    return row.slice(0, headers.length);
  });

  return { headers, rows };
}

type CsvViewMode = "table" | "chart" | "source";

let autoChartPromise: Promise<typeof import("../lib/auto-chart/index.ts")> | null = null;
function loadAutoChart() {
  if (!autoChartPromise) {
    autoChartPromise = import("../lib/auto-chart/index.ts");
  }
  return autoChartPromise;
}

export interface MarkdownCsvBlockProps {
  readonly source: string;
  readonly kind: "csv" | "tsv";
  readonly parsed: ParsedDelimitedTable;
}

export const MarkdownCsvBlock = memo(function MarkdownCsvBlock({
  source,
  kind,
  parsed,
}: MarkdownCsvBlockProps) {
  const { t } = useTranslation();
  const rawId = useId();
  const [view, setView] = useState<CsvViewMode>("table");
  const [copied, setCopied] = useState(false);
  const [chart, setChart] = useState<TableChartResult | null>(null);

  useEffect(() => {
    let cancelled = false;
    void loadAutoChart()
      .then(({ renderTableChart }) => {
        if (cancelled) return;
        const rendered = renderTableChart(parsed.headers, parsed.rows, `csv${rawId}`);
        setChart(rendered);
      })
      .catch(() => {
        if (!cancelled) setChart(null);
      });
    return () => {
      cancelled = true;
    };
  }, [parsed, rawId]);

  const viewOptions = useMemo<readonly SegmentedOption<CsvViewMode>[]>(() => {
    const opts: SegmentedOption<CsvViewMode>[] = [
      {
        value: "table",
        label: t("markdown.table.table"),
        icon: <Table2 strokeWidth={1.5} />,
      },
    ];
    if (chart) {
      opts.push({
        value: "chart",
        label: t("markdown.table.chart"),
        icon: <BarChart2 strokeWidth={1.5} />,
      });
    }
    opts.push({
      value: "source",
      label: t("code.source"),
      icon: <Code2 strokeWidth={1.5} />,
    });
    return opts;
  }, [chart, t]);

  const copy = () => {
    const payload = view === "chart" && chart ? chart.svg : source;
    void copyText(payload).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };

  return (
    <div className="my-2.5 overflow-hidden rounded-xl border border-[var(--border)] bg-[var(--code-bg)]">
      <div className="flex h-8 items-center justify-between gap-2 border-b border-[var(--border)] px-3 text-[11px] text-[var(--fg-subtle)] select-none">
        <div className="flex min-w-0 items-center gap-1.5">
          <FileTypeIcon path={`data.${kind}`} className="size-3.5 shrink-0" />
          <span className="font-mono uppercase">{kind}</span>
          <span className="font-mono text-[10.5px] opacity-80 tabular-nums">
            · {t("code.lines", { count: parsed.rows.length })}
          </span>
        </div>

        <div className="flex items-center gap-1">
          <SegmentedControl
            size="sm"
            value={view === "chart" && !chart ? "table" : view}
            onValueChange={setView}
            options={viewOptions}
          />
          {view === "chart" && chart && (
            <IconButton
              small
              label={t("markdown.visual.expand")}
              onClick={() =>
                openImageLightbox([
                  {
                    src: svgToLightboxDataUrl(chart.svg),
                    name: chart.title || kind.toUpperCase(),
                  },
                ])
              }
            >
              <Maximize2 className="size-3.5" strokeWidth={1.5} />
            </IconButton>
          )}
          <IconButton
            small
            label={copied ? t("code.copied") : t("code.copy")}
            onClick={copy}
          >
            {copied ? (
              <Check className="size-3.5 text-[var(--success)]" strokeWidth={2} />
            ) : (
              <Copy className="size-3.5" strokeWidth={1.5} />
            )}
          </IconButton>
        </div>
      </div>

      {view === "chart" && chart ? (
        <div
          className="mira-svg-canvas overflow-x-auto bg-[var(--surface)] px-4 py-3 [&_svg]:mx-auto [&_svg]:max-w-full"
          // Safe: SVG generated deterministically by internal `auto-chart` builder.
          // eslint-disable-next-line react/no-danger
          dangerouslySetInnerHTML={{ __html: chart.svg }}
        />
      ) : view === "source" ? (
        <pre className="max-h-80 overflow-auto px-3.5 py-2.5 font-mono text-[12.5px] leading-[19px] text-[var(--fg)]">
          <code>{source}</code>
        </pre>
      ) : (
        <div className="max-h-80 overflow-auto">
          <table className="m-0 w-full border-collapse text-left text-[12.5px]">
            <thead className="sticky top-0 bg-[var(--surface)]">
              <tr>
                {parsed.headers.map((header, idx) => (
                  <th
                    // eslint-disable-next-line react/no-array-index-key
                    key={idx}
                    className="border-b border-[var(--border)] px-3 py-1.5 font-medium text-[var(--fg-muted)]"
                  >
                    {header}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {parsed.rows.map((row, rIdx) => (
                <tr
                  // eslint-disable-next-line react/no-array-index-key
                  key={rIdx}
                  className="border-b border-[var(--border)]/60 last:border-b-0 hover:bg-[var(--hover)]"
                >
                  {row.map((cell, cIdx) => (
                    <td
                      // eslint-disable-next-line react/no-array-index-key
                      key={cIdx}
                      className="px-3 py-1.5 text-[var(--fg)] tabular-nums"
                    >
                      {cell}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
});
