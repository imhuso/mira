import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { beforeAll, describe, expect, it } from "vitest";
import {
  GithubPreflightView,
  type PreflightItemView,
  type PreflightReportView,
} from "../src/components/plugins/GithubPreflightSection.tsx";
import { ensureLanguageLoaded, i18n } from "../src/i18n/index.ts";

const ALL_OK: PreflightItemView[] = [
  { id: "repo_read", state: "ok" },
  { id: "issues_read", state: "ok" },
  { id: "issues_write", state: "ok", reason: "write_by_scope" },
  { id: "pulls_read", state: "ok" },
  { id: "pulls_write", state: "ok", reason: "write_by_scope" },
  { id: "contents_read", state: "ok" },
  { id: "checks_read", state: "ok" },
  { id: "statuses_read", state: "ok" },
];

const GUIDANCE = "PLUGIN-GUIDANCE-SENTINEL: grant Checks: Read";

function report(items: PreflightItemView[], guidance = ""): PreflightReportView {
  return {
    repo: "acme/platform",
    lang: "zh",
    checkedAt: Date.UTC(2026, 0, 1, 8, 0),
    items,
    hasMissing: items.some((i) => i.state === "missing_permission"),
    guidance,
  };
}

function render(props: {
  report: PreflightReportView | null;
  checking?: boolean;
  error?: string | null;
  guidanceOpen?: boolean;
}): string {
  return renderToStaticMarkup(
    createElement(
      I18nextProvider,
      { i18n },
      createElement(GithubPreflightView, {
        report: props.report,
        checking: props.checking ?? false,
        error: props.error ?? null,
        guidanceOpen: props.guidanceOpen ?? false,
        onToggleGuidance: () => {},
        onRecheck: () => {},
      }),
    ),
  );
}

function row(html: string, id: string): string {
  const match = html.match(new RegExp(`<li[^>]*data-preflight-item="${id}"[^>]*>.*?</li>`));
  expect(match, `row ${id}`).not.toBeNull();
  return match![0];
}

const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

describe("GithubPreflightView", () => {
  beforeAll(async () => {
    await ensureLanguageLoaded("zh-CN");
    await i18n.changeLanguage("zh-CN");
  });

  it("all ok: success summary, every row ok, no guidance", () => {
    const html = render({ report: report(ALL_OK) });
    expect(html).toContain('data-preflight-summary="ok"');
    expect(text(html)).toContain("权限齐全");
    expect(row(html, "checks_read")).toContain('data-status-tone="ok"');
    expect(html).not.toContain("查看修复方法");
  });

  it("no_ci is a neutral ok note, distinct from a missing permission", () => {
    const items = ALL_OK.map((i) =>
      i.id === "checks_read" || i.id === "statuses_read"
        ? { ...i, reason: "no_ci" }
        : i,
    );
    const html = render({ report: report(items) });
    const checks = row(html, "checks_read");
    expect(checks).toContain('data-preflight-kind="no_ci"');
    expect(checks).toContain('data-status-tone="idle"');
    expect(checks).not.toContain("--danger");
    expect(text(checks)).toContain("未检测到 CI，不是权限问题");
    expect(html).toContain('data-preflight-summary="ok"');
    expect(html).not.toContain("查看修复方法");
  });

  it("forbidden is a warning with the plugin guidance behind the disclosure", () => {
    const items = ALL_OK.map((i) =>
      i.id === "checks_read" ? { id: i.id, state: "missing_permission" as const, reason: "forbidden" } : i,
    );
    const closed = render({ report: report(items, GUIDANCE) });
    const checks = row(closed, "checks_read");
    expect(checks).toContain('data-preflight-kind="missing"');
    expect(checks).toContain('data-status-tone="error"');
    expect(checks).toContain("--danger");
    expect(text(checks)).toContain("缺少权限：凭证没有该权限");
    expect(text(closed)).toContain("缺少 1 项权限");
    expect(closed).toContain('class="ui-disclosure" data-open="false"');
    expect(closed).not.toContain(GUIDANCE);

    const open = render({ report: report(items, GUIDANCE), guidanceOpen: true });
    expect(open).toContain('class="ui-disclosure" data-open="true"');
    // Guidance text comes verbatim from the plugin report, not from UI copy.
    expect(open).toContain(GUIDANCE);
  });

  it("unverifiable and network errors use the waiting tone", () => {
    const items = ALL_OK.map((i) =>
      i.id === "issues_write"
        ? { id: i.id, state: "unverifiable" as const, reason: "write_unverifiable" }
        : i.id === "contents_read"
          ? { id: i.id, state: "network_error" as const, reason: "network" }
          : i,
    );
    const html = render({ report: report(items) });
    expect(html).toContain('data-preflight-summary="partial"');
    expect(row(html, "issues_write")).toContain('data-status-tone="waiting"');
    expect(text(row(html, "contents_read"))).toContain("无法连接 GitHub");
  });

  it("loading keeps all rows rendered so the card height is stable", () => {
    const loading = render({ report: null, checking: true });
    const loaded = render({ report: report(ALL_OK) });
    const count = (h: string) => (h.match(/data-preflight-item=/g) ?? []).length;
    expect(count(loading)).toBe(8);
    expect(count(loaded)).toBe(8);
    expect(loading).toContain('data-preflight-state="pending"');
    expect(text(loading)).toContain("正在检查");
  });

  it("shows humanized error text and never raw report internals", () => {
    const html = render({ report: null, error: "无法连接到服务" });
    expect(html).toContain('data-preflight-summary="error"');
    expect(text(html)).toContain("无法连接到服务");
  });

  it("renders english copy", async () => {
    await ensureLanguageLoaded("en");
    await i18n.changeLanguage("en");
    const items = ALL_OK.map((i) => (i.id === "checks_read" ? { ...i, reason: "no_ci" } : i));
    const html = render({ report: report(items) });
    expect(text(row(html, "checks_read"))).toContain("No CI detected, not a permission problem");
    await i18n.changeLanguage("zh-CN");
  });
});
