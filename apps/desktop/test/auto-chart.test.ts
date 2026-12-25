import { describe, expect, it } from "vitest";
import {
  extractTableFromHast,
  renderTableChart,
} from "../src/lib/auto-chart/index.ts";

describe("auto-chart", () => {
  it("renders a column-scaled multiples bar chart for webhook status metrics", () => {
    const res = renderTableChart(
      ["路径", "来源 IP", "次数", "edge / origin"],
      [
        ["/api/webhooks/payment/provider-a", "198.51.100.10", "1", "401 / 401"],
        ["/api/webhooks/payment/provider-b", "203.0.113.20", "23", "200 / 200"],
        ["同上", "203.0.113.20", "4", "401 / 401"],
        ["同上", "198.51.100.10", "1", "401 / 401"],
        ["同上", "203.0.113.21", "1", "500 / 500"],
        ["example.com (apex) 两条路径", "", "0", ""],
        ["路径含 provider-a 的其他变体", "", "0", ""],
      ],
      "test1",
    );

    expect(res).not.toBeNull();
    expect(res?.kind).toBe("multiples");
    expect(res?.svg).toContain("<svg");
    expect(res?.svg).toContain("scaled per column");
    expect(res?.svg).toContain("次数");
    expect(res?.svg).toContain("edge / origin");
    expect(res?.rowCount).toBe(7);
  });

  it("renders bar, progress, and line charts for typical numeric tables", () => {
    const bar = renderTableChart(
      ["Service", "Latency (ms)"],
      [
        ["Auth", "12 ms"],
        ["Checkout", "84 ms"],
        ["Search", "31 ms"],
        ["Catalog", "19 ms"],
      ],
    );
    expect(bar).not.toBeNull();
    expect(bar?.kind).toBe("bar");
    expect(bar?.svg).toContain("<svg");

    const progress = renderTableChart(
      ["Suite", "Pass"],
      [
        ["Unit", "48/48"],
        ["Integration", "19/20"],
        ["E2E", "11/15"],
      ],
    );
    expect(progress).not.toBeNull();
    expect(progress?.kind).toBe("progress");

    const line = renderTableChart(
      ["Date", "Requests", "Errors"],
      [
        ["2026-01-01", "1200", "12"],
        ["2026-01-02", "1450", "8"],
        ["2026-01-03", "1890", "5"],
        ["2026-01-04", "2100", "3"],
      ],
      "line1",
    );
    expect(line).not.toBeNull();
    expect(line?.kind).toBe("line");
    // Scoped SVG gradient IDs must include the instance prefix
    if (line?.svg.includes('id="')) {
      expect(line.svg).toContain('id="line1-');
    }
  });

  it("returns null for pure prose tables without plottable numbers", () => {
    const prose = renderTableChart(
      ["Component", "Responsibility", "Owner"],
      [
        ["Core", "Plugin runtime and event bus", "Platform"],
        ["Desktop", "Tauri WebView interface", "UI"],
        ["CLI", "Command parity client", "DX"],
      ],
    );
    expect(prose).toBeNull();
  });

  it("extracts headers and rows from HAST table nodes while preserving bold emphasis", () => {
    const hastTable = {
      type: "element",
      tagName: "table",
      children: [
        {
          type: "element",
          tagName: "thead",
          children: [
            {
              type: "element",
              tagName: "tr",
              children: [
                {
                  type: "element",
                  tagName: "th",
                  children: [{ type: "text", value: "Model" }],
                },
                {
                  type: "element",
                  tagName: "th",
                  children: [{ type: "text", value: "Score" }],
                },
              ],
            },
          ],
        },
        {
          type: "element",
          tagName: "tbody",
          children: [
            {
              type: "element",
              tagName: "tr",
              children: [
                {
                  type: "element",
                  tagName: "td",
                  children: [{ type: "text", value: "Alpha" }],
                },
                {
                  type: "element",
                  tagName: "td",
                  children: [
                    {
                      type: "element",
                      tagName: "strong",
                      children: [{ type: "text", value: "94.2%" }],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    };

    const extracted = extractTableFromHast(hastTable);
    expect(extracted).toEqual({
      headers: ["Model", "Score"],
      rows: [["Alpha", "**94.2%**"]],
    });
  });
});
