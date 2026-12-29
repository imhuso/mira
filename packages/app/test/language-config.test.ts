import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveCoreLocale } from "../src/i18n/index.ts";
import { MiraConfigStore } from "../src/mira-config.ts";

function setLocale(value: string): void {
  for (const name of ["LC_ALL", "LC_MESSAGES", "LANG"]) vi.stubEnv(name, value);
}

describe("interface language default", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("uses English when nothing valid is configured, whatever the OS locale is", () => {
    setLocale("zh_CN.UTF-8");
    expect(resolveCoreLocale(undefined)).toBe("en");
    expect(resolveCoreLocale("fr")).toBe("en");
  });

  it("honors explicit choices and follows the OS only for system", () => {
    setLocale("zh_CN.UTF-8");
    expect(resolveCoreLocale("en")).toBe("en");
    expect(resolveCoreLocale("system")).toBe("zh-CN");
    setLocale("en_US.UTF-8");
    expect(resolveCoreLocale("zh-CN")).toBe("zh-CN");
    expect(resolveCoreLocale("system")).toBe("en");
  });

  it("lets LC_ALL win over LANG and ignores the C locale", () => {
    vi.stubEnv("LC_ALL", "C.UTF-8");
    vi.stubEnv("LC_MESSAGES", "");
    vi.stubEnv("LANG", "zh_CN.UTF-8");
    expect(resolveCoreLocale("system")).toBe("zh-CN");
    vi.stubEnv("LC_ALL", "en_US.UTF-8");
    expect(resolveCoreLocale("system")).toBe("en");
  });

  it.each(["system", "en", "zh-CN"] as const)("persists an explicit %s across restarts", (language) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-language-"));
    try {
      const file = path.join(dir, "config.yml");
      new MiraConfigStore(file).update((cur) => ({ ...cur, language }));
      expect(new MiraConfigStore(file).read().language).toBe(language);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
