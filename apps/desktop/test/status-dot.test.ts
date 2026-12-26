import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import "../src/i18n/index.ts";
import {
  SessionRunningBackdrop,
  StatusDot,
} from "../src/components/ui/status-dot.tsx";

describe("StatusDot", () => {
  it("renders a precision tapered arc spinner for running state", () => {
    const html = renderToStaticMarkup(
      createElement(StatusDot, { tone: "running" }),
    );
    expect(html).toContain('role="img"');
    expect(html).toContain('data-status-tone="running"');
    expect(html).toContain('data-status-variant="indicator"');
    expect(html).toContain("size-3.5");
    expect(html).toContain("status-arc-spin");
    expect(html).toContain("<linearGradient");
  });

  it("renders a static (non-animated) marker for waiting state", () => {
    const html = renderToStaticMarkup(
      createElement(StatusDot, { tone: "waiting", size: "sm" }),
    );
    expect(html).toContain('role="img"');
    expect(html).toContain('data-status-tone="waiting"');
    expect(html).toContain("size-3");
    expect(html).not.toContain("class=\"status-");
  });

  it("renders a static check ring for done (archivable) state", () => {
    const html = renderToStaticMarkup(createElement(StatusDot, { tone: "done" }));
    expect(html).toContain('data-status-tone="done"');
    expect(html).toContain("<path");
    expect(html).not.toContain("status-arc-spin");
  });

  it("renders an exclamation alert ring for error state", () => {
    const html = renderToStaticMarkup(
      createElement(StatusDot, { tone: "error" }),
    );
    expect(html).toContain('role="img"');
    expect(html).toContain('data-status-tone="error"');
    expect(html).toContain("<line");
    expect(html.match(/<circle/g)).toHaveLength(2);
  });

  it("renders serene luminous dot for ok state and hollow ring for idle state", () => {
    const okHtml = renderToStaticMarkup(
      createElement(StatusDot, { tone: "ok" }),
    );
    expect(okHtml.match(/<circle/g)).toHaveLength(2);

    const idleHtml = renderToStaticMarkup(
      createElement(StatusDot, { tone: "idle" }),
    );
    expect(idleHtml).not.toContain('role="img"');
    expect(idleHtml.match(/<circle/g)).toHaveLength(1);
  });

  it("supports compact circular dot variant for avatar badges", () => {
    const html = renderToStaticMarkup(
      createElement(StatusDot, {
        tone: "waiting",
        variant: "dot",
        className: "size-2",
      }),
    );
    expect(html).toContain('data-status-variant="dot"');
    expect(html).not.toContain("status-dot-waiting");
    expect(html).toContain("size-2");
    expect(html).not.toContain("<svg");
  });

  it("renders a subtle ambient sheen backdrop for running session rows", () => {
    const html = renderToStaticMarkup(createElement(SessionRunningBackdrop));
    expect(html).toContain('aria-hidden="true"');
    expect(html).toContain('data-session-running-backdrop="true"');
    expect(html).toContain("session-running-sheen");
  });
});
