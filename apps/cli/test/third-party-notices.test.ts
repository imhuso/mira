import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  BUN_LIBRARIES,
  BUN_VERSION,
  fixedSections,
  npmLicense,
  renderNotices,
  type Component,
} from "../../../scripts/third-party-notices.ts";

const components: Component[] = [
  { name: "beta", version: "2.0.0", license: "MIT", source: "https://example.test/beta", texts: ["SHARED TEXT"] },
  { name: "bare", version: "1.0.0", license: "Apache-2.0", source: "https://example.test/bare", texts: [] },
  { name: "alpha", version: "1.0.0", license: "MIT", texts: ["SHARED TEXT"] },
];

describe("third-party notices", () => {
  it("covers Bun, JavaScriptCore, the provider logos and the privacy model plugin", () => {
    const body = renderNotices(components, fixedSections());
    expect(body).toContain("statically links JavaScriptCore");
    expect(body).toContain("https://github.com/oven-sh/WebKit");
    expect(body).toContain("trademarks of their respective owners");
    expect(body).toContain("Copyright (c) 2026 yetone");
  });

  it("reproduces the LGPL texts and every Bun library's license", () => {
    const body = renderNotices([], fixedSections());
    expect(body).toContain("GNU LIBRARY GENERAL PUBLIC LICENSE");
    expect(body).toContain("GNU LESSER GENERAL PUBLIC LICENSE");
    for (const library of BUN_LIBRARIES) expect(body).toContain(`Bun runtime library: ${library.name} (`);
    expect(body).toContain("Copyright (c) 2009-2014 Kazuho Oku");
    expect(body).not.toContain("#include <assert.h>");
    expect(body).not.toContain("not reproduced");
  });

  it("fails when a license file is missing", () => {
    const dir = mkdtempSync(join(tmpdir(), "licenses-"));
    try {
      cpSync(fileURLToPath(new URL("../../../scripts/licenses", import.meta.url)), dir, { recursive: true });
      rmSync(join(dir, "tinycc-COPYING.txt"));
      expect(() => fixedSections(dir)).toThrow("tinycc-COPYING.txt");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("lists a package without a license text with its license and source", () => {
    const body = renderNotices(components, []);
    const untexted = body.slice(body.indexOf("Components published without a license text"), body.indexOf("alpha 1.0.0, beta 2.0.0"));
    expect(untexted).toContain("bare 1.0.0 | Apache-2.0 | https://example.test/bare");
    expect(untexted).not.toContain("beta");
  });

  it("does not depend on the order components were found in", () => {
    expect(renderNotices([...components].reverse(), [])).toBe(renderNotices(components, []));
  });

  it("names the license of a package that only ships the file", () => {
    expect(npmLicense("khroma", undefined)).toBe("MIT");
    expect(npmLicense("unknown-package", undefined)).toBeUndefined();
  });

  it("describes the Bun release the app is built with", () => {
    const workflow = readFileSync(new URL("../../../.github/workflows/release.yml", import.meta.url), "utf8");
    expect(workflow).toContain(`bun-version: ${BUN_VERSION}`);
  });
});
