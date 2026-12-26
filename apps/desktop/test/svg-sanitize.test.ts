import { describe, expect, it } from "vitest";
import { sanitizeSvg } from "../src/lib/svg-sanitize.ts";

describe("svg-sanitize", () => {
  it("preserves clean SVG with theme tokens and scopes internal IDs", () => {
    const raw = `<svg width="480" height="160">
      <defs>
        <marker id="arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6">
          <path d="M 0 0 L 10 5 L 0 10 z" fill="var(--c1)" />
        </marker>
      </defs>
      <rect x="10" y="20" width="120" height="40" rx="8" fill="var(--surface)" stroke="var(--border)" />
      <line x1="130" y1="40" x2="220" y2="40" stroke="var(--c1)" marker-end="url(#arrow)" />
    </svg>`;

    const out = sanitizeSvg(raw, "s1");
    expect(out).not.toBeNull();
    expect(out).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(out).toContain('viewBox="0 0 480 160"');
    expect(out).toContain('id="s1-arrow"');
    expect(out).toContain("url(#s1-arrow)");
    expect(out).toContain("var(--c1)");
  });

  it("strips script, foreignObject, event handlers, and javascript URIs", () => {
    const unsafe = `<svg viewBox="0 0 200 100" onload="alert(1)">
      <script>alert("xss")</script>
      <foreignObject width="100" height="100"><div>bad</div></foreignObject>
      <a href="javascript:alert(2)"><rect width="50" height="50" onclick="evil()" /></a>
      <style>@import url("https://evil.example/a.css"); text { fill: var(--fg); }</style>
      <text x="10" y="20">Safe</text>
    </svg>`;

    const out = sanitizeSvg(unsafe, "s2");
    expect(out).not.toBeNull();
    expect(out).not.toContain("<script");
    expect(out).not.toContain("foreignObject");
    expect(out).not.toContain("onload");
    expect(out).not.toContain("onclick");
    expect(out).not.toContain("javascript:");
    expect(out).not.toContain("@import");
    expect(out).toContain("Safe");
  });

  it("returns null for incomplete or non-SVG content", () => {
    expect(sanitizeSvg("<div>not svg</div>")).toBeNull();
    expect(sanitizeSvg("<svg viewBox='0 0 10 10'><rect")).toBeNull();
  });
});
