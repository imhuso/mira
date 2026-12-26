import { describe, expect, it } from "vitest";
import en from "../src/locales/en/translation.json";
import zhCN from "../src/locales/zh-CN/translation.json";

function flatten(obj: object, prefix = ""): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (typeof v === "object" && v !== null) {
      Object.assign(out, flatten(v, key));
    } else {
      out[key] = String(v);
    }
  }
  return out;
}

const enFlat = flatten(en);
const zhFlat = flatten(zhCN);
const enKeys = new Set(Object.keys(enFlat));
const zhKeys = new Set(Object.keys(zhFlat));
const sourceFiles = import.meta.glob<string>("../src/**/*.{ts,tsx}", {
  query: "?raw",
  import: "default",
  eager: true,
});

function hasKey(key: string, keySet: Set<string>): boolean {
  return keySet.has(key) || keySet.has(`${key}_one`) || keySet.has(`${key}_other`);
}

describe("locales", () => {
  it("zh-CN and en define exactly the same keys with non-empty values", () => {
    expect(Object.keys(zhFlat).sort()).toEqual(Object.keys(enFlat).sort());
    const emptyEn = Object.entries(enFlat)
      .filter(([, v]) => v.trim() === "")
      .map(([k]) => k);
    const emptyZh = Object.entries(zhFlat)
      .filter(([, v]) => v.trim() === "")
      .map(([k]) => k);
    expect(emptyEn).toEqual([]);
    expect(emptyZh).toEqual([]);
  });

  it("every static t(...) key in desktop src exists in both en and zh-CN", () => {
    const staticCallRe =
      /(?<![a-zA-Z0-9_$.])(?:i18n\.)?t\(\s*(["'])([a-zA-Z0-9_.-]+)\1\s*(?:,|\))/g;
    const missing: string[] = [];

    for (const [file, content] of Object.entries(sourceFiles)) {
      const rel = file.replace(/^\.\.\/src\//, "");
      for (const m of content.matchAll(staticCallRe)) {
        const key = m[2];
        if (!key) continue;
        if (!hasKey(key, enKeys) || !hasKey(key, zhKeys)) {
          const line = content.slice(0, m.index ?? 0).split("\n").length;
          missing.push(`${rel}:${line} -> ${key}`);
        }
      }
    }

    expect(missing).toEqual([]);
  });

  it("every static call to a plural-only key passes count", () => {
    const callRe =
      /(?<![a-zA-Z0-9_$.])(?:i18n\.)?t\(\s*(["'])([a-zA-Z0-9_.-]+)\1\s*(?:,\s*\{([\s\S]*?)\})?\s*\)/g;
    const missingCount: string[] = [];

    for (const [file, content] of Object.entries(sourceFiles)) {
      const rel = file.replace(/^\.\.\/src\//, "");
      for (const m of content.matchAll(callRe)) {
        const key = m[2];
        if (!key) continue;
        const argObj = m[3];
        const isPluralOnly =
          !enKeys.has(key) && (enKeys.has(`${key}_one`) || enKeys.has(`${key}_other`));
        if (isPluralOnly && (!argObj || !/\bcount\b/.test(argObj))) {
          const line = content.slice(0, m.index ?? 0).split("\n").length;
          missingCount.push(`${rel}:${line} -> ${key}`);
        }
      }
    }

    expect(missingCount).toEqual([]);
  });
});
