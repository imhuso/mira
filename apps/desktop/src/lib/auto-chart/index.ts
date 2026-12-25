import { buildChart, type ChartKind, planChart } from "./chart-plan";
import { renderChartSvg } from "./chart-svg";
import { analyzeTable } from "./table-data";

export type { ChartKind };

export interface TableChartResult {
  readonly svg: string;
  readonly kind: ChartKind;
  readonly title?: string;
  readonly rowCount: number;
  readonly colCount: number;
}

export interface ExtractedMarkdownTable {
  readonly headers: readonly string[];
  readonly rows: readonly (readonly string[])[];
}

interface HastNode {
  readonly type?: string;
  readonly tagName?: string;
  readonly value?: string;
  readonly children?: readonly HastNode[];
}

function serializeCellNode(node: HastNode): string {
  if (node.type === "text") {
    return node.value ?? "";
  }
  if (node.type !== "element") {
    return "";
  }
  const inner = (node.children ?? []).map(serializeCellNode).join("");
  if (node.tagName === "strong" || node.tagName === "b") {
    const trimmed = inner.trim();
    return trimmed ? `**${trimmed}**` : inner;
  }
  if (node.tagName === "br") {
    return " ";
  }
  return inner;
}

function extractRowCells(tr: HastNode, cellTag: "th" | "td"): string[] {
  const cells: string[] = [];
  for (const child of tr.children ?? []) {
    if (child.type === "element" && (child.tagName === cellTag || child.tagName === "th" || child.tagName === "td")) {
      cells.push(serializeCellNode(child).replace(/\s+/g, " ").trim());
    }
  }
  return cells;
}

/**
 * Extracts raw header and body cell strings from a `react-markdown` HAST `<table>` node,
 * preserving `**bold**` markers so the chart engine recognizes emphasized values.
 */
export function extractTableFromHast(node: unknown): ExtractedMarkdownTable | null {
  if (!node || typeof node !== "object") return null;
  const table = node as HastNode;
  if (table.type !== "element" || table.tagName !== "table") return null;

  let headers: string[] = [];
  const rows: string[][] = [];

  for (const section of table.children ?? []) {
    if (section.type !== "element") continue;
    if (section.tagName === "thead") {
      for (const tr of section.children ?? []) {
        if (tr.type === "element" && tr.tagName === "tr") {
          headers = extractRowCells(tr, "th");
          break;
        }
      }
    } else if (section.tagName === "tbody") {
      for (const tr of section.children ?? []) {
        if (tr.type === "element" && tr.tagName === "tr") {
          const cells = extractRowCells(tr, "td");
          if (cells.length > 0) {
            rows.push(cells);
          }
        }
      }
    } else if (section.tagName === "tr") {
      const cells = extractRowCells(section, "td");
      if (headers.length === 0) {
        headers = cells;
      } else if (cells.length > 0) {
        rows.push(cells);
      }
    }
  }

  if (headers.length === 0 || rows.length === 0) return null;
  return { headers, rows };
}

/**
 * Scopes internal SVG `<defs>` IDs (`chart-ink`, `fade-*`) with a per-instance prefix
 * so multiple inline charts in the same document never collide when one unmounts.
 */
function scopeSvgIds(svg: string, prefix: string): string {
  const safe = prefix.replace(/[^a-zA-Z0-9_-]/g, "");
  if (!safe) return svg;
  return svg
    .replace(/id="(chart-ink|fade-[a-zA-Z0-9_-]+)"/g, `id="${safe}-$1"`)
    .replace(/url\(#(chart-ink|fade-[a-zA-Z0-9_-]+)\)/g, `url(#${safe}-$1)`);
}

/**
 * Analyzes a Markdown table and renders an automatic vector SVG chart if the data
 * supports a meaningful visualization. Returns `null` for non-numeric / prose tables.
 */
export function renderTableChart(
  headers: readonly string[],
  rows: readonly (readonly string[])[],
  idPrefix?: string,
): TableChartResult | null {
  if (headers.length < 2 || rows.length < 2) return null;
  try {
    const analysis = analyzeTable(headers, rows);
    const plan = planChart(analysis);
    if (!plan) return null;
    const spec = buildChart(analysis, plan);
    if (!spec) return null;
    const rawSvg = renderChartSvg(spec);
    if (!rawSvg) return null;
    const svg = idPrefix ? scopeSvgIds(rawSvg, idPrefix) : rawSvg;
    return {
      svg,
      kind: spec.kind,
      ...(spec.title ? { title: spec.title } : {}),
      rowCount: rows.length,
      colCount: headers.length,
    };
  } catch {
    return null;
  }
}
